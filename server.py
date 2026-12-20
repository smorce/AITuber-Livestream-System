import asyncio
from collections import deque
from contextlib import asynccontextmanager, suppress
from email.utils import mktime_tz, parsedate_tz
import io
import json
import logging
import os
from pathlib import Path
import re
import shutil
import stat
import tomllib
import time
from uuid import uuid4
import wave

import anyio
import httpx
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, RedirectResponse, Response, StreamingResponse
from starlette.middleware.trustedhost import TrustedHostMiddleware

from avatar_runtime import ALT_PREFIX, FILL_DEFAULTS, MAX_GESTURES, GestureTagFilter, fill_gestures, text_anchors, wav_duration
from speech_runtime import SpeechRuntime
from video_runtime import VideoRuntime
import video_diag
from tools import gamebar_report

ROOT = Path(__file__).resolve().parent
CONFIG = tomllib.loads((ROOT / 'config.toml').read_text(encoding='utf-8'))
TV = 'ブラウン管TV_配信プラットフォーム.html'
log = logging.getLogger('aituber')


SPEECH_CHUNK = 150


def split_text(text):
    """合成の単位に分ける。短い断片を別々に読ませると、余った時間を別の言葉で埋めてしまうので、
    文（。！？）をつないで SPEECH_CHUNK 文字までを1回で読ませる。それより長い文だけ途中で切る。"""
    parts = []
    for sentence in re.findall(r'[^。！？!?\n]+[。！？!?\n]*|[。！？!?\n]+', text):
        for piece in (sentence[i:i + SPEECH_CHUNK] for i in range(0, len(sentence), SPEECH_CHUNK)):
            if parts and len(parts[-1]) + len(piece) <= SPEECH_CHUNK:
                parts[-1] += piece
            else:
                parts.append(piece)
    return [p for p in parts if p.strip()]


def avatar_config():
    return CONFIG.get('avatar', {})


VIDEO_DIAG_PATH = ROOT / '.runtime/video-diagnostics.jsonl'
_video_clips = None
_diag_dir_ready = None
_gestures_cache_key = None
_gestures_cache_value = None


def _file_stamp(path: Path):
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _extract_clips(graph):
    return {clip['file'] for clip in graph['clips'] if '/' not in clip['file'] and '\\' not in clip['file']}


def _extract_gestures(manifest, graph):
    if graph is not None:
        try:
            return tuple(dict.fromkeys(tag for tags in graph['keyframes'].values() for tag in tags))
        except KeyError:
            pass
    return tuple(manifest.get('tags', {}))


def _preload_avatar_metadata():
    """起動時に manifest / videos.json を1回だけ読み、_video_clips と身ぶり一覧のキャッシュを温める。"""
    global _video_clips, _gestures_cache_key, _gestures_cache_value
    try:
        rel = avatar_config()['manifest']
        path = ROOT / rel
        manifest_stamp = _file_stamp(path)
        manifest = json.loads(path.read_text(encoding='utf-8'))
        videos_rel = manifest.get('videos')
        videos_path = path.parent / videos_rel if videos_rel else None
        videos_stamp = _file_stamp(videos_path) if videos_path else None
        graph = None
        if videos_path is not None:
            try:
                graph = json.loads(videos_path.read_text(encoding='utf-8'))
            except (KeyError, OSError, ValueError):
                graph = None
        if _video_clips is None:
            try:
                _video_clips = _extract_clips(graph) if graph is not None else set()
            except (KeyError, TypeError, ValueError):
                _video_clips = set()
        try:
            gestures = _extract_gestures(manifest, graph)
        except (KeyError, TypeError, ValueError):
            gestures = ()
        _gestures_cache_key = (str(path), manifest_stamp, str(videos_path) if videos_path else None, videos_stamp)
        _gestures_cache_value = gestures
    except (KeyError, TypeError, OSError, ValueError):
        if _video_clips is None:
            _video_clips = set()


def video_clip_names():
    """映像の乱れの記録で受け付ける動画名（キーフレーム動画の一覧の素材のファイル名）。読めなければ空。"""
    global _video_clips
    if _video_clips is None:
        try:
            path = ROOT / avatar_config()['manifest']
            manifest = json.loads(path.read_text(encoding='utf-8'))
            graph = json.loads((path.parent / manifest['videos']).read_text(encoding='utf-8'))
            _video_clips = _extract_clips(graph)
        except (KeyError, TypeError, OSError, ValueError):
            _video_clips = set()
    return _video_clips


def record_video_diag(event):
    # 記録は調べるためだけのもの。どんな失敗も再生へ波及させない。
    global _diag_dir_ready
    try:
        data = video_diag.row(event, video_clip_names())
        if data is not None:
            parent = VIDEO_DIAG_PATH.parent
            if _diag_dir_ready != parent:
                parent.mkdir(parents=True, exist_ok=True)
                _diag_dir_ready = parent
            if not video_diag.append(VIDEO_DIAG_PATH, data) and not parent.is_dir():
                # 稼働中にフォルダが消されたら、1回だけ作り直して書き直す。
                parent.mkdir(parents=True, exist_ok=True)
                video_diag.append(VIDEO_DIAG_PATH, data)
    except Exception as error:  # noqa: BLE001
        log.warning('Video diagnostics skipped: %s', error)


async def record_video_diag_async(event):
    await asyncio.to_thread(record_video_diag, event)


def avatar_gestures():
    """素材一覧に登録された身ぶり（通常姿勢以外）。素材一覧が無ければ空。

    キーフレーム動画の一覧があれば、キーフレームに付いたタグを使う（読めなければ静止画の身ぶり）。
    """
    global _gestures_cache_key, _gestures_cache_value
    try:
        path = ROOT / avatar_config()['manifest']
    except (KeyError, TypeError):
        return []
    manifest_stamp = _file_stamp(path)
    if manifest_stamp is None:
        return []
    if (_gestures_cache_key is not None
            and _gestures_cache_key[0] == str(path)
            and _gestures_cache_key[1] == manifest_stamp):
        cached_vpath, cached_vstamp = _gestures_cache_key[2], _gestures_cache_key[3]
        current_vstamp = _file_stamp(Path(cached_vpath)) if cached_vpath else None
        if current_vstamp == cached_vstamp:
            return list(_gestures_cache_value)
    try:
        manifest = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return []
    videos_rel = manifest.get('videos')
    videos_path = path.parent / videos_rel if videos_rel else None
    videos_stamp = _file_stamp(videos_path) if videos_path else None
    graph = None
    if videos_path is not None and videos_stamp is not None:
        try:
            graph = json.loads(videos_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            graph = None
    try:
        gestures = _extract_gestures(manifest, graph)
    except (KeyError, TypeError, ValueError):
        return []
    _gestures_cache_key = (str(path), manifest_stamp, str(videos_path) if videos_path else None, videos_stamp)
    _gestures_cache_value = gestures
    return list(gestures)


GESTURE_HINTS = {
    'deny': '手のひらを向けて制する。否定・打ち消し・断り（違う、〜じゃない、〜じゃなくて、〜ではない、そんなことない、いや、ダメ、別に〜ないし）',
    'palm_up': '手のひらを上に向けて差し出す。説明・例示・提案（ほら、例えば、〜してみたら）',
    'emphasis': '人差し指を立てる。強調・要点・注意（大事なのは、ポイントは、絶対に）',
    'wave': '手を振る。あいさつ・呼びかけ（こんにちは、やっほー、またね）',
    'hand_chest': '胸に手を当てる。自分のこと・本心（私は、私に任せて、正直に言うと）',
    'shrug': '両手を広げる。お手上げ・わからない・仕方ない（さあね、知らないわよ、しょうがないわね）',
    'think': 'あごに指を当てる。考える・迷う（うーん、そうね…、どうかしら）',
    'fist': '小さくガッツポーズ。意気込み・喜び・応援（よし、がんばる、やったわ、任せなさい）',
    'thanks': '胸の前で両手を合わせる。お礼・お願い・謝罪（ありがとう、お願い、ごめんね）',
    'smile': '笑顔。うれしい・楽しい（ふふっ、うれしい、楽しみ）',
    'shy': '照れる・目をそらす。褒められた・本音がばれた（べ、別に、そんなこと言われても）',
    'cross_arms': '腕を組む。不満・すねる・強がり（ふん、知らないわよ、勝手にすれば）',
    'surprised': '驚く（えっ、うそ、本当に？）',
    'troubled': '困る・もじもじする（どうしよう、困ったわね、ごめんなさい…）',
}
# 実在する身ぶりだけで例を作るため、登録された身ぶりの組み合わせごとに用意する。
GESTURE_RULES = {'deny': '否定の言葉で始まる文には必ず[deny]を付けます。相手の言葉を否定・訂正して返すときは、最初のタグを[deny]にします。'}
GESTURE_EXAMPLE = ('deny', 'emphasis'), '例: [deny]違うわよ、AIの絵じゃないの。[emphasis]大事なのは光の当て方よ。'


# 予備の例は、説明の途中でも浮かない身ぶりを先に並べる（例の先頭がそのまま選ばれやすいため）。
ALT_EXAMPLE_ORDER = ('palm_up', 'hand_chest', 'smile', 'think', 'emphasis')
# その場面だけの反応は、例に出さない（説明の途中で手を振る・否定するのを避ける）。
ALT_EXAMPLE_AVOID = ('wave', 'deny', 'surprised', 'thanks')


def alternative_instruction(gestures):
    """返答の末尾に予備の身ぶり候補を書かせる指示。例は登録された身ぶりだけで作る。"""
    preferred = [g for g in ALT_EXAMPLE_ORDER if g in gestures]
    others = [g for g in gestures if g not in preferred and g not in ALT_EXAMPLE_AVOID]
    names = (preferred + others)[:2] or list(gestures)[:2]
    example = ''.join(f'[{ALT_PREFIX}{g}]' for g in names)
    if not names:
        return ''
    used = names[0]
    return ('返答の最後に、返答全体に合う予備の身ぶりを、本文のタグとは別の種類で2〜4個、'
            f'[{ALT_PREFIX}身ぶり名]の形で続けて書いてください（例: {example}）。'
            '予備は話の途中のどこで使っても自然な、説明・自分のこと・笑顔・考える・強調のような身ぶりを選びます。'
            'あいさつ・否定・驚き・お礼のように、その場面だけの身ぶりは、返答全体を通して当てはまる場合を除き予備にしないでください。'
            '予備は同じ動きが続くときの差し替えに使い、身ぶりの個数には数えません。'
            '末尾を書く前に本文で使った名前をすべて候補から除いてください。'
            f'例えば本文に[{used}]を付けたら、予備に[{ALT_PREFIX}{used}]は使えません。'
            '残りが少ないときは、無理に数をそろえず自然な候補だけにしてください。')


def gesture_instruction(gestures):
    names = '、'.join(f'[{g}]={GESTURE_HINTS.get(g, g)}' for g in gestures)
    rules = ''.join(rule for g, rule in GESTURE_RULES.items() if g in gestures)
    example = GESTURE_EXAMPLE[1] if set(GESTURE_EXAMPLE[0]) <= set(gestures) else ''
    return ('返答の読み上げに合わせて身ぶりを付けられます。使える身ぶり: ' + names + '。'
            '身ぶりを付けたい文や語の直前にタグを1つ書いてください。内容に合う身ぶりを選び、不要なら付けません。'
            f'1つの返答で最大{MAX_GESTURES}個まで使えます。長い返答では、話題や文の切れ目ごとに違う身ぶりを選び、'
            '同じ身ぶりを続けず、40文字ほど間を空けて全体に散らしてください。'
            + rules + example + alternative_instruction(gestures) +
            'タグは表示されず、読み上げもされません。ふだんの返答は1〜4文、120文字程度までにしてください。'
            'ただし視聴者が長く・詳しく・たっぷり話すよう求めたときは、それに合わせて300文字程度まで話してかまいません。')


def with_instruction(messages, instruction):
    if messages and messages[0].get('role') == 'system' and isinstance(messages[0].get('content'), str):
        return [{**messages[0], 'content': messages[0]['content'] + '\n\n' + instruction}, *messages[1:]]
    return [{'role': 'system', 'content': instruction}, *messages]


CODEX_PREAMBLE = ('あなたはライブ配信のアバターとして、視聴者のチャットに日本語で返答します。'
                  'ツールやファイルは使わず、下の会話に続く返答を考えてください。')
CODEX_ROLES = {'system': '指示', 'user': '視聴者', 'assistant': 'あなた'}


def codex_prompt(messages):
    """チャット履歴をCodexへ渡す1つの文章にまとめる。思考過程（reasoning_content）は渡さない。"""
    lines = [CODEX_PREAMBLE, '']
    for message in messages:
        content = message.get('content') or ''
        if isinstance(content, list):
            content = ''.join(part.get('text', '') for part in content if isinstance(part, dict))
        lines.append(f"[{CODEX_ROLES.get(message.get('role'), message.get('role'))}]\n{content}\n")
    lines.append('上の会話に続く「あなた」の返答の本文だけを書いてください。')
    return '\n'.join(lines)


def codex_command(config, workdir, output):
    binary = config.get('executable') or shutil.which('codex')
    if not binary:
        raise RuntimeError('codex executable not found; install Codex CLI or set llm.executable')
    return [binary, 'exec', '-m', config['model'], '-c', f"model_reasoning_effort={config['reasoning_effort']}",
            '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-C', str(workdir), '-o', str(output)]


async def run_codex(config, prompt):
    """`codex exec` に標準入力で指示を渡し、最後の返答を返す。中断・時間切れでは子プロセスごと終了する。"""
    workdir = ROOT / '.runtime/codex-llm'
    workdir.mkdir(parents=True, exist_ok=True)
    output = workdir / f'{uuid4().hex}.txt'
    process = await asyncio.create_subprocess_exec(
        *codex_command(config, workdir, output), stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
        creationflags=0x08000000 if os.name == 'nt' else 0)
    try:
        _, stderr = await asyncio.wait_for(process.communicate(prompt.encode('utf-8')), config['timeout_seconds'])
        if process.returncode != 0:
            tail = stderr.decode('utf-8', 'replace').strip().splitlines()[-3:]
            raise RuntimeError(f'codex exited with {process.returncode}: ' + ' / '.join(tail))
        return output.read_text(encoding='utf-8').strip()
    except BaseException:
        # チャットが切れたときの中断は、後始末の await も中断し続ける。守らないと codex が裏で動き続ける。
        with anyio.move_on_after(10, shield=True):
            if process.returncode is None:
                if os.name == 'nt':
                    killer = await asyncio.create_subprocess_exec('taskkill', '/T', '/F', '/PID', str(process.pid),
                                                                  stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
                    await killer.wait()
                else:
                    process.kill()
                await process.wait()
        raise
    finally:
        # ファイルを消せなくても、返答や中断を別の失敗にすり替えない。
        with suppress(OSError):
            output.unlink(missing_ok=True)


def join_wavs(chunks):
    output = io.BytesIO()
    with wave.open(output, 'wb') as target:
        expected = None
        for chunk in chunks:
            with wave.open(io.BytesIO(chunk), 'rb') as source:
                params = (source.getnchannels(), source.getsampwidth(), source.getframerate())
                if expected is None:
                    expected = params
                    target.setnchannels(params[0])
                    target.setsampwidth(params[1])
                    target.setframerate(params[2])
                if params != expected:
                    raise RuntimeError('Inconsistent speech WAV format')
                target.writeframes(source.readframes(source.getnframes()))
    return output.getvalue()


def _plan_avatar_utterance(chunks, segments, fill, avatar_cfg):
    audio = join_wavs([wav for _, wav in chunks])
    gestures = None
    if avatar_cfg.get('enabled'):
        planned = segments
        if fill:
            # LLMの返答だけ、実際の声の長さに合わせて身ぶりを補う（定型文は書いたまま）。
            options = {k: avatar_cfg[k] for k in FILL_DEFAULTS if k in avatar_cfg}
            planned = fill_gestures(segments, avatar_gestures(), wav_duration(audio), options)
        gestures = text_anchors(planned, chunks)
    return audio, gestures


def plan_moras(chunks):
    # 辞書と解析器は実験を有効にしたときだけ読み込む。音声と身ぶりは失敗時にも再生する。
    try:
        from mora import plan
        return plan(chunks)
    except Exception:
        log.exception('Mora alignment unavailable')
        return []


class Hub:
    def __init__(self):
        self.generation = 0
        self.jobs = asyncio.Queue()
        self.pending = deque()
        self.audio = {}
        self.video = {}
        self.gestures = {}
        self.moras = {}
        self.video_runtime = VideoRuntime(CONFIG.get('video', {}), ROOT, ROOT / '.runtime/video')
        self.owner = None
        self.ready = False
        self.current = None
        self.reserved = set()
        self.speech_states = {}
        self.monitors = set()
        self.tv_generations = {}
        self.delivery_lock = asyncio.Lock()
        self.llm_lock = asyncio.Lock()
        self.llm_task = None
        self.synth_task = None
        self.speech = SpeechRuntime(CONFIG['speech'], ROOT / '.runtime')

    def clear_state(self, *, cleanup_videos=True):
        self.generation += 1
        self.pending.clear()
        self.audio.clear()
        videos = list(self.video)
        self.video.clear()
        self.gestures.clear()
        self.moras.clear()
        self.reserved.clear()
        self.speech_states.clear()
        self.current = None
        while not self.jobs.empty():
            self.jobs.get_nowait()
        if cleanup_videos:
            for ident in videos:
                self.video_runtime.cleanup(ident)
        return videos

    async def notify(self, event):
        for ws in list(self.monitors):
            try:
                await ws.send_json(event)
            except (OSError, RuntimeError, WebSocketDisconnect):
                self.monitors.discard(ws)

    def tv_status(self):
        return {'connected': self.owner is not None, 'ready': self.ready}

    async def send_tv_clear(self, ws):
        generation = self.generation
        await ws.send_json({'type': 'clear', 'generation': generation})
        self.tv_generations[ws] = generation

    def is_current(self, owner, ident, generation):
        return self.owner is owner and self.current == ident and self.generation == generation

    def release_current(self, ident):
        self.current = None
        self.audio.pop(ident, None)
        self.gestures.pop(ident, None)
        self.moras.pop(ident, None)
        self.reserved.discard(ident)
        return self.video.pop(ident, None)

    async def set_speech_status(self, ident, phase, generation, **details):
        # 新しい世代の状態は、チャットが snapshot を受け取ってから通知する。
        async with self.delivery_lock:
            if generation != self.generation:
                return
            previous = self.speech_states.get(ident, {})
            now = time.time()
            state = {**previous, 'type':'speech_status', 'id':ident, 'generation':generation,
                     'phase':phase, 'created_at':previous.get('created_at', now),
                     'phase_started_at':previous.get('phase_started_at', now) if previous.get('phase') == phase else now,
                     **details}
            self.speech_states[ident] = state
            for old_id, old in list(self.speech_states.items()):
                if len(self.speech_states) <= 40:
                    break
                if old['phase'] in ('completed', 'failed', 'cancelled'):
                    self.speech_states.pop(old_id)
        await self.notify(state)

    async def dispatch(self):
        async with self.delivery_lock:
            if not (self.owner and self.ready and self.current is None and self.pending):
                return
            ident = self.pending.popleft()
            gen = self.generation
            owner = self.owner
            self.current = ident
        await self.set_speech_status(ident, 'preparing_playback', gen)
        async with self.delivery_lock:
            if not self.is_current(owner, ident, gen):
                return
            event = {'type': 'utterance', 'id': ident, 'generation': gen,
                     'url': '/api/audio/' + ident,
                     'mode': 'lipsync' if ident in self.video else 'fixed',
                     'video_url': '/api/video/' + ident if ident in self.video else None}
            if ident in self.gestures:
                event.update(mode='avatar', manifest='/' + avatar_config()['manifest'],
                             gestures=self.gestures[ident])
                if ident in self.moras:
                    event['moras'] = self.moras[ident]
            try:
                await owner.send_json(event)
            except (OSError, RuntimeError, WebSocketDisconnect):
                if not self.is_current(owner, ident, gen):
                    return
                self.owner = None
                self.ready = False
                video = self.release_current(ident)
            else:
                return
        if video:
            await asyncio.to_thread(self.video_runtime.cleanup, ident)
        await self.set_speech_status(ident, 'failed', gen, message='TV disconnected; active speech cancelled')
        await self.notify({'type': 'tv_status', **self.tv_status()})

    async def worker(self):
        while True:
            item = await self.jobs.get()
            ident, generation, text, fill = item
            if generation != self.generation:
                continue
            try:
                segments = text if isinstance(text, list) else [{'text': text, 'gesture': None}]
                # 身ぶりのタグでは区切らず、発話全体を読ませる（身ぶりの時刻は text_anchors で見積もる）。
                parts = split_text(''.join(segment['text'] for segment in segments))
                completed = 0
                async def runtime_status(phase, **details):
                    await self.set_speech_status(ident, phase, generation, completed=completed, total=len(parts), **details)
                self.speech.on_status = runtime_status
                await runtime_status('loading' if self.speech.process is None else 'synthesizing')
                async def generate():
                    nonlocal completed
                    chunks = []
                    for part in parts:
                        chunks.append((part, await self.speech.synthesize(part)))
                        completed += 1
                        await runtime_status('synthesizing')
                    avatar_cfg = avatar_config()
                    raw_bytes = sum(len(wav) for _, wav in chunks)
                    if fill or len(chunks) > 4 or raw_bytes > 120_000:
                        audio, gestures = await asyncio.to_thread(
                            _plan_avatar_utterance, chunks, segments, fill, avatar_cfg)
                    else:
                        audio, gestures = _plan_avatar_utterance(chunks, segments, fill, avatar_cfg)
                    if gestures is not None:
                        marks = []
                        if avatar_cfg.get('mora_lipsync'):
                            # 長い返答でも解析だけで再生を待たせ続けない。
                            with suppress(TimeoutError):
                                marks = await asyncio.wait_for(asyncio.to_thread(plan_moras, chunks), .05)
                        if generation == self.generation:
                            self.gestures[ident] = gestures
                            if marks:
                                self.moras[ident] = marks
                    elif CONFIG.get('video', {}).get('enabled'):
                        self.video_runtime.on_status = runtime_status
                        try:
                            path = await self.video_runtime.generate(ident, audio)
                            if generation == self.generation:
                                self.video[ident] = path
                            else:
                                await asyncio.to_thread(self.video_runtime.cleanup, ident)
                        except Exception as exc:
                            log.exception('Video generation failed: %s', ident)
                            await self.set_speech_status(ident, 'video_fallback', generation, warning=f'Fixed video fallback: {exc}')
                        finally:
                            self.video_runtime.on_status = None
                    return audio
                self.synth_task = asyncio.create_task(generate())
                audio = await self.synth_task
                if generation == self.generation:
                    self.audio[ident] = audio
                    self.pending.append(ident)
                    await self.set_speech_status(ident, 'waiting', generation)
                    await self.dispatch()
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    raise
                await self.speech.stop()
            except Exception as exc:
                self.reserved.discard(ident)
                log.exception('Synthesis failed: %s', ident)
                await self.set_speech_status(ident, 'failed', generation, message=f'{type(exc).__name__}: {exc}')
            finally:
                self.speech.on_status = None
                self.synth_task = None


hub = Hub()


def _cleanup_stale_videos(video_runtime):
    if video_runtime.work.exists():
        for path in video_runtime.work.iterdir():
            if path.is_dir() and re.fullmatch('[a-f0-9]{32}', path.name):
                video_runtime.cleanup(path.name)


@asynccontextmanager
async def lifespan(app):
    global hub
    hub = Hub()
    await asyncio.to_thread(_cleanup_stale_videos, hub.video_runtime)
    await asyncio.to_thread(_preload_avatar_metadata)
    if avatar_config().get('mora_lipsync'):
        await asyncio.to_thread(plan_moras, [])
    worker = asyncio.create_task(hub.worker())
    captures = asyncio.create_task(gamebar_report.watch())
    yield
    captures.cancel()
    with suppress(asyncio.CancelledError):
        await captures
    worker.cancel()
    with suppress(asyncio.CancelledError):
        await worker
    await hub.speech.stop()


app = FastAPI(title='ブラウン管TV 配信プラットフォーム', lifespan=lifespan)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=['127.0.0.1', 'localhost', '[::1]', 'testserver'])


@app.middleware('http')
async def same_origin(request, call_next):
    origin = request.headers.get('origin')
    if origin and origin != str(request.base_url).rstrip('/'):
        return Response('Cross-origin requests are not allowed', status_code=403)
    if request.headers.get('sec-fetch-site') == 'cross-site':
        return Response('Cross-site requests are not allowed', status_code=403)
    response = await call_next(request)
    response.headers['X-Content-Type-Options'] = 'nosniff'
    return response


@app.get('/api/config')
async def config():
    return {'generation': hub.generation, **CONFIG['playback']}


@app.get('/health')
async def health():
    if CONFIG['llm'].get('backend') == 'codex':
        return {'status': 'ok', 'backend': 'codex', 'busy': hub.llm_lock.locked(),
                'speech_device': hub.speech.actual_device or hub.speech.device, 'queue': len(hub.reserved)}
    try:
        async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
            r = await client.get(CONFIG['llm']['base_url'].removesuffix('/v1') + '/health')
            r.raise_for_status()
            data = r.json()
        return {**data, 'speech_device': hub.speech.actual_device or hub.speech.device, 'queue': len(hub.reserved)}
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(503, f'LLM unavailable: {exc}') from exc


@app.get('/v1/models')
async def models():
    if CONFIG['llm'].get('backend') == 'codex':
        return {'object': 'list', 'data': [{'id': CONFIG['llm']['model'], 'object': 'model', 'owned_by': 'codex'}]}
    try:
        async with httpx.AsyncClient(trust_env=False, timeout=5) as client:
            r = await client.get(CONFIG['llm']['base_url'] + '/models')
            r.raise_for_status()
            return r.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, f'LLM model discovery failed: {exc}') from exc


def sse(data):
    return 'data: ' + json.dumps(data, ensure_ascii=False) + '\n\n'


async def enqueue_speech(generation, payload, fill=False):
    """読み上げを予約して音声合成の順番に入れる。満杯なら None。fill=True なら合成後に身ぶりを補う。"""
    if len(hub.reserved) >= CONFIG['playback']['queue_limit']:
        return None
    ident = uuid4().hex
    hub.reserved.add(ident)
    await hub.set_speech_status(ident, 'queued', generation)
    hub.jobs.put_nowait((ident, generation, payload, fill))
    return ident


def parse_preset(text):
    """身ぶりタグ付きの定型文を、表示文と合成用の内容に分ける。"""
    gestures = avatar_gestures() if avatar_config().get('enabled') else []
    tags = GestureTagFilter(gestures)
    shown = tags.feed(text) + tags.finish()
    return shown, tags.segments() if gestures else shown


@app.get('/api/presets')
async def presets():
    items = avatar_config().get('presets', [])
    return await asyncio.to_thread(lambda: [{'label': p['label'], 'text': parse_preset(p['text'])[0]} for p in items])


@app.post('/api/presets/{index}')
async def speak_preset(index: int):
    items = avatar_config().get('presets', [])
    if not 0 <= index < len(items):
        raise HTTPException(404, 'Unknown preset')
    shown, payload = await asyncio.to_thread(parse_preset, items[index]['text'])
    ident = await enqueue_speech(hub.generation, payload)
    if not ident:
        raise HTTPException(409, 'Speech queue is full')
    return {'id': ident, 'text': shown}


class ClosingStreamingResponse(StreamingResponse):
    """相手が切れて yield で止まった本文も必ず閉じ、持っているロックをすぐ放す。"""

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            with anyio.CancelScope(shield=True):
                await self.body_iterator.aclose()


@app.post('/v1/chat/completions')
async def chat(request: Request):
    body = await request.json()
    if not isinstance(body.get('messages'), list) or not body['messages']:
        raise HTTPException(400, 'messages must be a nonempty list')
    if hub.llm_lock.locked():
        raise HTTPException(409, 'Another LLM request is active')
    generation = hub.generation
    gestures = await asyncio.to_thread(avatar_gestures) if avatar_config().get('enabled') else []
    tags = GestureTagFilter(gestures) if gestures else None

    async def stream():
        async with hub.llm_lock:
            hub.llm_task = asyncio.current_task()
            content, finish, truncated = '', None, False
            try:
                if CONFIG['llm'].get('backend') == 'codex':
                    messages = body['messages']
                    if tags:
                        messages = with_instruction(messages, gesture_instruction(gestures))
                    reply = await run_codex(CONFIG['llm'], codex_prompt(messages))
                    if generation != hub.generation:
                        return
                    shown = tags.feed(reply) if tags else reply
                    content, finish = shown, 'stop'
                    if shown:
                        yield sse({'choices': [{'index': 0, 'delta': {'content': shown}}]})
                    yield sse({'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]})
                else:
                    async with httpx.AsyncClient(trust_env=False, timeout=CONFIG['llm']['timeout_seconds']) as client:
                        model_data = await client.get(CONFIG['llm']['base_url'] + '/models')
                        model_data.raise_for_status()
                        payload = dict(body)
                        payload['model'] = CONFIG['llm'].get('model', model_data.json()['data'][0]['id'])
                        if CONFIG['llm'].get('backend') == 'llama_cpp':
                            payload['chat_template_kwargs'] = {'enable_thinking': bool(payload.pop('enable_thinking', False))}
                            for field in ('reasoning', 'reasoning_effort', 'reasoning_budget', 'reasoning_budget_tokens', 'reasoning_budget_message'):
                                payload.pop(field, None)
                        payload['stream'] = True
                        payload.pop('generation', None)
                        if tags:
                            payload['messages'] = with_instruction(payload['messages'], gesture_instruction(gestures))
                        async with client.stream('POST', CONFIG['llm']['base_url'] + '/chat/completions', json=payload) as upstream:
                            upstream.raise_for_status()
                            async for line in upstream.aiter_lines():
                                if generation != hub.generation:
                                    return
                                if not line.startswith('data:'):
                                    continue
                                raw = line[5:].strip()
                                if raw == '[DONE]':
                                    break
                                obj = json.loads(raw)
                                truncated = truncated or bool(obj.get('truncated'))
                                if obj.get('error'):
                                    yield sse(obj)
                                    return
                                choices = obj.get('choices') or []
                                if choices:
                                    choice = choices[0]
                                    delta = choice.get('delta') or {}
                                    if tags and delta.get('content'):
                                        delta['content'] = tags.feed(delta['content'])
                                    content += delta.get('content') or ''
                                    finish = choice.get('finish_reason') or finish
                                yield sse(obj)
                if tags:
                    rest = tags.finish()
                    if rest:
                        content += rest
                        yield sse({'choices': [{'index': 0, 'delta': {'content': rest}}]})
                if generation == hub.generation and finish == 'stop' and not truncated and content.strip():
                    if not await enqueue_speech(generation, tags.segments() if tags else content, fill=bool(tags)):
                        yield sse({'speech_error': 'Speech queue is full; reply was not queued'})
                yield 'data: [DONE]\n\n'
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.exception('LLM request failed')
                yield sse({'error': {'message': f'LLM request failed: {exc}'}})
            finally:
                hub.llm_task = None
    return ClosingStreamingResponse(stream(), media_type='text/event-stream', headers={'Cache-Control': 'no-store'})


@app.post('/api/clear')
async def clear():
    # TV は clear を受け取ると再生を取り消すので、新しい配送に先立って通知する。
    async with hub.delivery_lock:
        owner, llm_task, synth_task = hub.owner, hub.llm_task, hub.synth_task
        videos = hub.clear_state(cleanup_videos=False)
        generation = hub.generation
        if llm_task:
            llm_task.cancel()
        if synth_task and not synth_task.cancelling():
            synth_task.cancel()
        if owner:
            try:
                await hub.send_tv_clear(owner)
            except (OSError, RuntimeError, WebSocketDisconnect):
                if hub.owner is owner:
                    hub.owner = None
                    hub.ready = False
        await hub.notify({'type':'speech_snapshot', 'generation':generation, 'states':[], 'tv':hub.tv_status()})
    for ident in videos:
        await asyncio.to_thread(hub.video_runtime.cleanup, ident)
    # 削除中に次の clear が完了していれば、その世代を応答する。
    return {'generation': hub.generation}


@app.get('/api/audio/{ident}')
async def audio(ident: str):
    if ident not in hub.audio:
        raise HTTPException(404, 'Audio expired or unavailable')
    return Response(hub.audio[ident], media_type='audio/wav', headers={'Cache-Control': 'no-store'})


@app.get('/api/video/{ident}')
async def generated_video(ident: str):
    path = hub.video.get(ident)
    if path is None:
        raise HTTPException(404, 'Video expired or unavailable')
    st = await asyncio.to_thread(_stat_regular_file, path)
    if st is None:
        raise HTTPException(404, 'Video expired or unavailable')
    return FileResponse(path, media_type='video/mp4', headers={'Cache-Control': 'no-store'}, stat_result=st)


@app.websocket('/ws')
async def websocket(ws: WebSocket):
    origin = ws.headers.get('origin')
    if origin != 'http://' + ws.headers.get('host', ''):
        await ws.close(code=1008)
        return
    await ws.accept()
    monitor = ws.query_params.get('role') == 'chat'
    try:
        async with hub.delivery_lock:
            owner = not monitor and ws.query_params.get('preview') != '1' and hub.owner is None
            if owner:
                hub.owner = ws
                hub.ready = False
            await ws.send_json({'type': 'hello', 'owner': owner, 'generation': hub.generation, **CONFIG['playback']})
            if monitor:
                await ws.send_json({'type':'speech_snapshot', 'generation':hub.generation,
                                    'states':list(hub.speech_states.values()), 'tv':hub.tv_status()})
                hub.monitors.add(ws)
            else:
                hub.tv_generations[ws] = hub.generation
        if owner:
            await hub.notify({'type':'tv_status', **hub.tv_status()})
        while True:
            event = await ws.receive_json()
            if event.get('type') == 'ping':
                await ws.send_json({'type': 'pong'})
                continue
            if event.get('type') == 'claim':
                if monitor or ws.query_params.get('preview') == '1':
                    await ws.send_json({'type': 'claim_denied', 'message': 'Preview cannot play audio'})
                    continue
                claim_failed = False
                async with hub.delivery_lock:
                    if hub.owner is ws:
                        await ws.send_json({'type': 'role', 'owner': True})
                    elif hub.current is not None:
                        await ws.send_json({'type': 'claim_denied', 'message': 'Another TV is playing speech'})
                        continue
                    else:
                        previous, hub.owner = hub.owner, None
                        hub.ready = False
                        if previous:
                            try:
                                await previous.send_json({'type': 'role', 'owner': False})
                            except (OSError, RuntimeError, WebSocketDisconnect):
                                pass
                        try:
                            # TV が世代を更新する clear を、再生権の承認より先に届ける。
                            if hub.tv_generations[ws] != hub.generation:
                                await hub.send_tv_clear(ws)
                            await ws.send_json({'type': 'role', 'owner': True})
                        except (OSError, RuntimeError, WebSocketDisconnect):
                            claim_failed = True
                        else:
                            hub.owner = ws
                            continue
                await hub.notify({'type':'tv_status', **hub.tv_status()})
                if claim_failed:
                    break
                continue
            if hub.owner is not ws:
                continue
            if event.get('type') == 'video_diag':
                await record_video_diag_async(event)
                continue
            if event.get('type') == 'fallback' and event.get('id') == hub.current and event.get('generation') == hub.generation:
                await hub.set_speech_status(hub.current, 'preparing_playback', hub.generation, warning='Fixed video fallback: ' + event.get('message', 'Video preparation failed'))
            if event.get('type') == 'ready':
                hub.ready = bool(event.get('ready'))
                await hub.notify({'type':'tv_status', **hub.tv_status()})
            ident, generation = hub.current, hub.generation
            if ident is not None and event.get('id') == ident and event.get('generation') == generation:
                if event.get('type') in ('started', 'ended', 'failed', 'cancelled'):
                    log.info('Speech %s: %s', event['type'], ident)
                phases = {'started':'playing', 'audio_ended':'finishing', 'ended':'completed', 'failed':'failed', 'cancelled':'cancelled'}
                if event.get('type') in phases:
                    details = {'message':event.get('message') or 'Speech playback failed'} if event['type'] == 'failed' else {}
                    await hub.set_speech_status(ident, phases[event['type']], generation, **details)
                if event.get('type') in ('ended', 'failed', 'cancelled') and hub.is_current(ws, ident, generation):
                    if hub.release_current(ident):
                        await asyncio.to_thread(hub.video_runtime.cleanup, ident)
            await hub.dispatch()
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        hub.monitors.discard(ws)
        async with hub.delivery_lock:
            hub.tv_generations.pop(ws, None)
            was_owner = hub.owner is ws
            if was_owner:
                hub.owner = None
                hub.ready = False
                # 所有権と発話を同時に切り離し、次の接続に古い発話を引き継がせない。
                ident, generation = hub.current, hub.generation
                video = hub.release_current(ident) if ident else None
        if was_owner:
            if video:
                await asyncio.to_thread(hub.video_runtime.cleanup, ident)
            if ident:
                await hub.set_speech_status(ident, 'failed', generation, message='TV disconnected; active speech cancelled')
            await hub.notify({'type':'tv_status', **hub.tv_status()})


def review_videos():
    return {
        'latest': (ROOT / '.runtime/review/latest.mp4', '最新の生成動画'),
        'pipeline': (ROOT / '.runtime/pipeline-video.mp4', 'チャット連携の検証動画'),
        **{f'soulx-{seconds}s': (ROOT / f'.runtime/soulx-{seconds}s.mp4', f'{seconds}秒の生成テスト')
           for seconds in (3, 5, 10)},
    }


def _stat_regular_file(path: Path):
    try:
        st = os.stat(path)
        return st if stat.S_ISREG(st.st_mode) else None
    except OSError:
        return None


def _collect_review_videos():
    videos = []
    for ident, (path, label) in review_videos().items():
        st = _stat_regular_file(path)
        if st is not None:
            videos.append({
                'id': ident, 'label': label, 'bytes': st.st_size,
                'updated_at': st.st_mtime,
                'url': f'/api/soulx-review/video/{ident}?v={st.st_mtime_ns}',
            })
    return {'videos': videos}


@app.get('/api/soulx-review/videos')
async def review_catalog():
    return await asyncio.to_thread(_collect_review_videos)


@app.get('/api/soulx-review/video/{ident}')
async def review_video(ident: str):
    entry = review_videos().get(ident)
    if entry is None:
        raise HTTPException(404, 'Review video not found')
    st = await asyncio.to_thread(_stat_regular_file, entry[0])
    if st is None:
        raise HTTPException(404, 'Review video not found')
    return FileResponse(entry[0], media_type='video/mp4', headers={'Cache-Control': 'no-store'}, stat_result=st)


def _collect_public(root: Path) -> set[str]:
    public = {'web/index.html', 'web/soulx-review.html', 'web/playback-core.js', 'web/tv-controller.js', 'web/chat-bridge.js',
              'web/avatar-core.js', 'web/avatar-player.js', TV}
    with os.scandir(root) as it:
        for entry in it:
            if os.path.splitext(entry.name)[1].lower() in ('.mp4', '.png') and os.path.exists(entry.path):
                public.add(entry.name)
    avatar_dir = root / 'avatar'
    if avatar_dir.is_dir():
        for dirpath, _, filenames in os.walk(avatar_dir):
            rel_dir = os.path.relpath(dirpath, root).replace(os.sep, '/')
            for fn in filenames:
                if os.path.splitext(fn)[1].lower() in ('.png', '.json', '.mp4') and os.path.exists(os.path.join(dirpath, fn)):
                    public.add(f'{rel_dir}/{fn}')
    return public


PUBLIC = _collect_public(ROOT)


def _parse_http_date(value: str | None):
    if not value:
        return None
    parts = parsedate_tz(value)
    if parts is None:
        return None
    try:
        return mktime_tz(parts)
    except (OverflowError, ValueError):
        return None


def _is_not_modified(response_headers, request_headers) -> bool:
    if_none_match = request_headers.get('if-none-match')
    if if_none_match:
        if if_none_match.strip() == '*':
            return True
        etag = response_headers['etag']
        return etag in (tag.strip().removeprefix('W/') for tag in if_none_match.split(','))
    if_modified_since = _parse_http_date(request_headers.get('if-modified-since'))
    last_modified = _parse_http_date(response_headers.get('last-modified'))
    return if_modified_since is not None and last_modified is not None and if_modified_since >= last_modified


async def _static_file_response(request: Request, file_path: Path, headers: dict[str, str] | None = None):
    st = await asyncio.to_thread(_stat_regular_file, file_path)
    if st is None:
        raise HTTPException(404, 'Asset not found')
    response = FileResponse(file_path, headers=headers, stat_result=st)
    if request.method in ('GET', 'HEAD') and _is_not_modified(response.headers, request.headers):
        not_modified_headers = {k: v for k, v in response.headers.items() if k in ('etag', 'last-modified', 'cache-control')}
        return Response(status_code=304, headers=not_modified_headers)
    return response


@app.get('/')
async def index(request: Request):
    return await _static_file_response(request, ROOT / 'web/index.html', {'Cache-Control': 'no-cache'})


@app.get('/ブラウン管TV_映像エディター_XYZデバッグ版.html')
async def legacy_tv(request: Request):
    suffix = '?' + request.url.query if request.url.query else ''
    return RedirectResponse('/' + TV + suffix, status_code=307)


@app.get('/favicon.ico')
async def favicon():
    return Response(status_code=204)


# 動画は Chrome の HTTP キャッシュに入れない。Range 要求で入った動画は、次の読み込みが
# ERR_CACHE_OPERATION_NOT_SUPPORTED で失敗することがあり、その間アバターの体の映像が止まる。
ASSET_CACHE = {'.html': 'no-cache', '.js': 'no-cache', '.mp4': 'no-store'}


@app.get('/{path:path}')
async def assets(request: Request, path: str):
    if path not in PUBLIC:
        raise HTTPException(404, 'Asset not found')
    cache = ASSET_CACHE.get(Path(path).suffix)
    return await _static_file_response(request, ROOT / path, {'Cache-Control': cache} if cache else None)


if __name__ == '__main__':
    import uvicorn
    logging.basicConfig(level=logging.INFO)
    logging.getLogger('httpx').setLevel(logging.WARNING)
    uvicorn.run(app, host='127.0.0.1', port=17863, access_log=False)
