"""口パク比較の録画のカチンコ（白い四角と「ピッ」）を測り、映像と音のずれを直す。

録画ページは発話の前と後に1回ずつ、同じ音声の時刻に白い四角（BOX）を描き、ピッを鳴らす。
ブラウザの録画（MediaRecorder）では映像と音が少しずれて記録されるので、最初のカチンコで音をずらして揃え、
揃えた後の動画をもう一度測って、前後のカチンコがどちらも1コマ以内で揃っていることを確かめる。
"""
import hashlib
import json
from pathlib import Path
import subprocess

FPS = 60
RATE = 48000
# 白い四角の位置（録画する絵は 480×528。上の 480×480 がアバター、下の帯の右端が四角）。
WIDTH, HEIGHT = 480, 528
BOX = (432, 480, 48, 48)
FLASH_LEVEL = 200
FLASH_QUIET = 5
BEEP_LEVEL = 0.25
BEEP_QUIET = 0.3
# 揃えた後に許すずれ（1コマ＋丸め）。
TOLERANCE = 1 / FPS + 0.005
VOICE_KEYS = ('model', 'seed', 'instructions', 'reference_audio', 'duration_scale')


class ClapError(RuntimeError):
    pass


def _edges(values, threshold, quiet):
    """threshold 以上になった位置のうち、直前 quiet 個がすべて threshold 未満のもの。"""
    edges, below = [], quiet
    for i, v in enumerate(values):
        if v >= threshold:
            if below >= quiet:
                edges.append(i)
            below = 0
        else:
            below += 1
    return edges


def _first_last(edges, what):
    if len(edges) < 2:
        raise ClapError(f'{what}のカチンコが2つ見つかりません（{len(edges)}個）')
    return edges[0], edges[-1]


def video_claps(levels, fps=FPS):
    """コマごとの四角の明るさ（0〜255）から、最初と最後のカチンコの時刻（秒）。"""
    first, last = _first_last(_edges(levels, FLASH_LEVEL, FLASH_QUIET), '映像')
    return first / fps, last / fps


def audio_claps(samples, rate=RATE):
    """音（-1〜1）から、静かなところのあとに鳴った最初と最後のピッの時刻（秒）。"""
    window = rate // 1000
    peaks = [max(abs(v) for v in samples[i:i + window]) for i in range(0, len(samples), window)]
    first, last = _first_last(_edges(peaks, BEEP_LEVEL, round(BEEP_QUIET * 1000)), '音')

    def onset(k):
        start = k * window
        return next(i for i in range(start, start + window) if abs(samples[i]) >= BEEP_LEVEL) / rate
    return onset(first), onset(last)


def offsets(video, audio):
    """音が映像より何秒遅れているか（最初・最後のカチンコ）と、その差。"""
    start, end = audio[0] - video[0], audio[1] - video[1]
    return {'start': start, 'end': end, 'drift': end - start}


def shift_filter(late):
    """音が late 秒遅れているのを直す ffmpeg の音声フィルター。"""
    if late > 0:
        return f'atrim=start={late:.6f},asetpts=PTS-STARTPTS'
    if late < 0:
        return f'adelay={-late * 1000:.3f}:all=1'
    return 'anull'


def cache_key(text, speech_cfg):
    """合成した声の作り置きの名前。文と、声が変わる設定だけで決める。"""
    voice = {k: speech_cfg.get(k) for k in VOICE_KEYS}
    data = json.dumps({'text': text, **voice}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(data.encode('utf-8')).hexdigest()[:16]


def _run(args):
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', *args], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


# 映像と音を、どちらも入力の時刻の 0 から並べる（音が後から始まれば頭に無音を足す）。
VIDEO_FROM_ZERO = f'fps={FPS}:start_time=0'
AUDIO_FROM_ZERO = 'aresample=async=1:first_pts=0'


def measure(path, work):
    """動画のカチンコを測る。work は作業用のフォルダ。"""
    x, y, w, h = BOX
    levels_path, audio_path = Path(work) / 'levels.raw', Path(work) / 'audio.raw'
    _run(['-i', str(path),
          '-map', '0:v:0', '-vf', f'{VIDEO_FROM_ZERO},crop={w}:{h}:{x}:{y},scale=1:1:flags=area,format=gray',
          '-f', 'rawvideo', str(levels_path),
          '-map', '0:a:0', '-af', AUDIO_FROM_ZERO, '-ac', '1', '-ar', str(RATE), '-f', 's16le', str(audio_path)])
    levels = list(levels_path.read_bytes())
    data = audio_path.read_bytes()
    samples = [int.from_bytes(data[i:i + 2], 'little', signed=True) / 32768 for i in range(0, len(data) - 1, 2)]
    levels_path.unlink()
    audio_path.unlink()
    return offsets(video_claps(levels), audio_claps(samples))


def process(raw, out, work):
    """録画（raw）の音を最初のカチンコで映像に揃え、60fps の mp4（out）にする。揃えた後の測り直しも返す。"""
    before = measure(raw, work)
    _run(['-i', str(raw), '-map', '0:v:0', '-map', '0:a:0',
          '-vf', f'{VIDEO_FROM_ZERO},format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
          '-af', f'{AUDIO_FROM_ZERO},{shift_filter(before["start"])}', '-c:a', 'aac', '-b:a', '192k',
          '-movflags', '+faststart', str(out)])
    after = measure(out, work)
    ok = abs(after['start']) <= TOLERANCE and abs(after['end']) <= TOLERANCE
    return {'before': before, 'after': after, 'verified': ok}
