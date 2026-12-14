# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow"]
# ///
"""キーフレームと中割のコマから、再生に使う遷移動画と clip_table.json を作る。

- キーフレーム: `00. 待機.png`, `01. 身ぶり_wave：手を振る.jpeg` … 番号 00 が待機（ホーム）。
  「身ぶり_」の後ろがタグ、「：」の後ろがキーフレーム名になる。
- 中割: `<番号>-start/<番号>→<番号>/0001.png …`。1 枚目と最後のコマがキーフレーム。
- 書き出し: `<開始の名前>→<終了の名前>.mp4`（tools/build_avatar_videos.py がそのまま読む）。
  最初・最後のキーフレームとほとんど同じコマが続く部分は、キーフレームを 1 枚だけ残して省く
  （止まっている間を待たずに、早く動き出し早く着くため）。
"""
import argparse
import json
import re
import subprocess
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

ARROW = '→'
# 最初・最後のコマとの差（240×240 の明るさの差の平均, 0〜255）がこれ以下なら止まっているとみなす。
STILL = 1.0
MEASURE = 240
FPS = 24


def keyframe_info(filename):
    match = re.match(r'^(\d+)\.\s*(?:身ぶり_([A-Za-z_]+)：)?(.+)$', Path(filename).stem)
    return (match[1], match[3], match[2]) if match else None


def keyframe_table(folder, mouths):
    infos = sorted(i for i in map(keyframe_info, (p.name for p in Path(folder).iterdir())) if i)
    names = {number: name for number, name, _ in infos}
    keyframes = {name: [tag] if tag else [] for _, name, tag in infos}
    return names, {'home': names['00'], 'keyframes': keyframes, 'mouths': mouths}


def trim(from_start, to_end, threshold):
    """残すコマの番号。最初のコマと同じ間は最後の 1 枚、最後のコマと同じ間は最初の 1 枚だけ残す。"""
    n = len(from_start)
    moving = [i for i in range(n) if from_start[i] > threshold]
    arriving = [i for i in range(n) if to_end[i] > threshold]
    if not moving or not arriving:
        return [0, n - 1]
    start, end = max(moving[0] - 1, 0), min(arriving[-1] + 1, n - 1)
    return sorted({0, *range(start, end + 1), n - 1})


def _read(path, size):
    small = min(size, MEASURE)
    with Image.open(path) as source:
        image = source if source.mode == 'RGB' else source.convert('RGB')
        rgb = image if image.size == (size, size) else image.resize((size, size), Image.LANCZOS)
        gray = image.convert('L')
        if gray.size != (small, small):
            gray = gray.resize((small, small))
        return np.asarray(rgb), np.asarray(gray, np.float32)


def _encode(frames, out, fps):
    h, w = frames[0].shape[:2]
    command = ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}', '-r', str(fps), '-i', '-',
               '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-g', str(fps), '-movflags', '+faststart', str(out)]
    # 全コマを 1 本に連結せず、1 コマずつ書く（ffmpeg が先に終わったら書くのをやめて終了コードを見る）。
    with subprocess.Popen(command, stdin=subprocess.PIPE) as proc:
        try:
            try:
                for frame in frames:
                    proc.stdin.write(memoryview(np.ascontiguousarray(frame)))
            except BrokenPipeError:
                pass
            try:
                proc.stdin.close()
            except BrokenPipeError:
                pass
            returncode = proc.wait()
        finally:
            if proc.returncode is None:
                proc.kill()
                proc.wait()
    if returncode:
        raise subprocess.CalledProcessError(returncode, command)


def _convert_one(source, out, size, fps, threshold):
    files = sorted(source.glob('*.png'))
    read = [_read(f, size) for f in files]
    gray = [g for _, g in read]
    from_start = [float(np.abs(g - gray[0]).mean()) for g in gray]
    to_end = [float(np.abs(g - gray[-1]).mean()) for g in gray]
    kept = trim(from_start, to_end, threshold)
    frames = [read[i][0] for i in kept]
    del read, gray
    _encode(frames, out, fps)
    return out, len(files), len(kept)


def convert(source, out, names, size=480, fps=FPS, threshold=STILL, jobs=1):
    """中割のフォルダーごとに動画を作る。動画が中割のコマより新しければ作り直さない。作った動画の一覧を返す。"""
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    tasks = []
    for folder in sorted(Path(source).glob(f'*-start/*{ARROW}*')):
        start, end = folder.name.split(ARROW, 1)
        if start not in names or end not in names:
            print(f'注意: {folder.name} のキーフレームの番号がありません')
            continue
        target = out / f'{names[start]}{ARROW}{names[end]}.mp4'
        newest = max((p.stat().st_mtime for p in folder.glob('*.png')), default=0)
        if target.exists() and target.stat().st_mtime >= newest:
            continue
        tasks.append((folder, target))
    with ProcessPoolExecutor(jobs) as pool:
        results = pool.map(_convert_one, *zip(*tasks), *([x] * len(tasks) for x in (size, fps, threshold))) if tasks else []
        for target, total, kept in results:
            print(f'{target.name}: {total} → {kept} コマ', flush=True)
    return [target for _, target in tasks]


def main():
    parser = argparse.ArgumentParser(description='キーフレームと中割から遷移動画と clip_table.json を作る')
    parser.add_argument('--keyframes', default='動画生成の指示書/キーフレーム')
    parser.add_argument('--inbetweens', default='動画生成の指示書/中割')
    parser.add_argument('--out', default='avatar/rose/videos')
    parser.add_argument('--jobs', type=int, default=4)
    args = parser.parse_args()
    out = Path(args.out)
    table_path = out / 'clip_table.json'
    old = json.loads(table_path.read_text(encoding='utf-8')) if table_path.exists() else {}
    names, table = keyframe_table(args.keyframes, old.get('mouths', {}))
    # 手で測った使う範囲（timing）は、表を作り直しても残す。
    if 'timing' in old:
        table['timing'] = old['timing']
    out.mkdir(parents=True, exist_ok=True)
    table_path.write_text(json.dumps(table, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    written = convert(args.inbetweens, out, names, jobs=args.jobs)
    print(f'{len(written)} 本 → {out}')


if __name__ == '__main__':
    main()
