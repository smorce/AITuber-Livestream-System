"""口パク比較の録画ページと確認ページを http://127.0.0.1:17871/ で出す。

/      : 録画ページ（record.html）。定型文を本番の再生コードでしゃべらせ、口の合わせ方ごとに1本ずつ録る。
/view  : 確認ページ（view.html）。録った動画を1本ずつ、コマ送り・スロー・目隠しで見て、評価を残す。

定型文の声は本番と同じ設定（config.toml の [speech]）で、本番とは別のポートの Speech.cpp で作り、
.runtime/lipsync-compare/audio に作り置く。録画は .runtime/lipsync-compare/runs/<日時>/ に保存する。
本番のサーバー（17863）と同時に動かしてよい。

  uv run --link-mode=copy python tools/lipsync_compare/serve.py
"""
import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import re
import sys
import time

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402  本番の定型文の読み方・声の合成・身ぶりの時刻をそのまま使う
from speech_runtime import SpeechRuntime  # noqa: E402
from tools.lipsync_compare import measure  # noqa: E402

HERE = Path(__file__).parent
OUT = ROOT / '.runtime/lipsync-compare'
AUDIO = OUT / 'audio'
RUNS = OUT / 'runs'
PORT = 17871
SPEECH_PORT = 17875
RUN_NAME = re.compile(r'\d{8}-\d{6}')
RATINGS = ('good', 'slight', 'bad')

speech = SpeechRuntime({**server.CONFIG['speech'], 'base_url': f'http://127.0.0.1:{SPEECH_PORT}'}, ROOT / '.runtime')
index_lock = asyncio.Lock()


def html(name):
    async def page(request):
        return FileResponse(HERE / name, headers={'Cache-Control': 'no-store'})
    return page


def presets():
    return server.avatar_config().get('presets', [])


async def config(request):
    return JSONResponse({
        'manifest': '/' + server.avatar_config()['manifest'],
        'mouthLead': float(server.CONFIG['playback'].get('mouth_lead', 0)),
        'width': measure.WIDTH, 'height': measure.HEIGHT, 'box': measure.BOX,
    })


async def preset_list(request):
    items = await asyncio.to_thread(lambda: [
        {'index': i, 'label': p['label'], 'text': server.parse_preset(p['text'])[0]} for i, p in enumerate(presets())])
    return JSONResponse(items)


async def prepare(request):
    """定型文の声と身ぶりの時刻を作る（作り置きがあればそれを使う）。本番の発話と同じ手順。"""
    index = int(request.path_params['index'])
    items = presets()
    if not 0 <= index < len(items):
        return JSONResponse({'error': 'unknown preset'}, status_code=404)
    shown, payload = await asyncio.to_thread(server.parse_preset, items[index]['text'])
    key = measure.cache_key(items[index]['text'], server.CONFIG['speech'])
    wav, meta = AUDIO / f'{key}.wav', AUDIO / f'{key}.json'
    if not (wav.exists() and meta.exists()):
        segments = payload if isinstance(payload, list) else [{'text': payload, 'gesture': None}]
        chunks = [(part, await speech.synthesize(part)) for part in server.split_text(''.join(s['text'] for s in segments))]
        audio, gestures = await asyncio.to_thread(
            server._plan_avatar_utterance, chunks, segments, False, server.avatar_config())
        AUDIO.mkdir(parents=True, exist_ok=True)
        wav.write_bytes(audio)
        meta.write_text(json.dumps({'text': shown, 'gestures': gestures or []}, ensure_ascii=False), encoding='utf-8')
    data = json.loads(meta.read_text(encoding='utf-8'))
    def alignment():
        try:
            from mora import align
            return align(shown, wav.read_bytes())
        except (ImportError, RuntimeError, ValueError):
            return []

    marks = await asyncio.to_thread(alignment)
    return JSONResponse({'index': index, 'label': items[index]['label'], 'audio': f'/audio/{key}.wav',
                         'moras': marks, **data})


def run_dir(name):
    if not RUN_NAME.fullmatch(name or ''):
        raise ValueError('bad run')
    return RUNS / name


def read_index(folder):
    return json.loads((folder / 'index.json').read_text(encoding='utf-8'))


def write_index(folder, index):
    path = folder / 'index.json'
    path.with_suffix('.tmp').write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding='utf-8')
    path.with_suffix('.tmp').replace(path)


async def new_run(request):
    body = await request.json()
    name = time.strftime('%Y%m%d-%H%M%S')
    folder = RUNS / name
    folder.mkdir(parents=True)
    write_index(folder, {'run': name, 'created': time.strftime('%Y-%m-%d %H:%M:%S'),
                         'mouthLead': body.get('mouthLead'), 'userAgent': body.get('userAgent'),
                         'videos': [], 'ratings': {}})
    return JSONResponse({'run': name})


async def upload(request):
    """1本の録画を受け取り、カチンコで音を揃えて mp4 にする。"""
    q = request.query_params
    folder = run_dir(q['run'])
    info = json.loads(q['meta'])
    stem = f'{int(info["preset"]):02d}-{info["variant"]}-{int(info.get("take", 1))}'
    if not re.fullmatch(r'\d{2}-[A-Z]-\d+', stem):
        return JSONResponse({'error': 'bad name'}, status_code=400)
    raw = folder / f'{stem}.webm'
    raw.write_bytes(await request.body())
    work = folder / f'.work-{stem}'
    work.mkdir(exist_ok=True)
    entry = {**info, 'file': f'{stem}.mp4'}
    try:
        entry['sync'] = await asyncio.to_thread(measure.process, raw, folder / entry['file'], work)
    except Exception as exc:  # カチンコが取れない録画も、失敗として一覧に残す
        entry['error'] = f'{type(exc).__name__}: {exc}'
    finally:
        work.rmdir()
    async with index_lock:
        index = read_index(folder)
        index['videos'] = [v for v in index['videos'] if v['file'] != entry['file']] + [entry]
        write_index(folder, index)
    return JSONResponse(entry)


async def runs(request):
    names = sorted((p.name for p in RUNS.glob('*') if RUN_NAME.fullmatch(p.name)), reverse=True) if RUNS.exists() else []
    out = []
    for name in names:
        index = read_index(RUNS / name)
        out.append({'run': name, 'created': index['created'], 'count': len(index['videos'])})
    return JSONResponse(out)


async def run_index(request):
    return JSONResponse(read_index(run_dir(request.path_params['run'])))


async def rate(request):
    body = await request.json()
    folder = run_dir(body['run'])
    if body.get('rating') not in (*RATINGS, None):
        return JSONResponse({'error': 'bad rating'}, status_code=400)
    async with index_lock:
        index = read_index(folder)
        if not any(v['file'] == body['file'] for v in index['videos']):
            return JSONResponse({'error': 'unknown file'}, status_code=404)
        index['ratings'][body['file']] = {'rating': body.get('rating'), 'note': str(body.get('note', ''))[:500]}
        write_index(folder, index)
    return JSONResponse({'ok': True})


async def run_file(request):
    folder = run_dir(request.path_params['run'])
    name = request.path_params['name']
    if not re.fullmatch(r'\d{2}-[A-Z]-\d+\.mp4', name) or not (folder / name).is_file():
        return JSONResponse({'error': 'not found'}, status_code=404)
    return FileResponse(folder / name, media_type='video/mp4')


@asynccontextmanager
async def lifespan(app):
    yield
    await speech.stop()


app = Starlette(lifespan=lifespan, routes=[
    Route('/', html('record.html')),
    Route('/view', html('view.html')),
    Route('/api/config', config),
    Route('/api/presets', preset_list),
    Route('/api/prepare/{index:int}', prepare, methods=['POST']),
    Route('/api/runs', runs),
    Route('/api/runs', new_run, methods=['POST']),
    Route('/api/runs/{run}', run_index),
    Route('/api/upload', upload, methods=['POST']),
    Route('/api/rate', rate, methods=['POST']),
    Route('/files/{run}/{name}', run_file),
    Mount('/audio', StaticFiles(directory=AUDIO, check_dir=False)),
    Mount('/tool', StaticFiles(directory=HERE)),
    Mount('/web', StaticFiles(directory=ROOT / 'web')),
    Mount('/avatar', StaticFiles(directory=ROOT / 'avatar')),
])

if __name__ == '__main__':
    AUDIO.mkdir(parents=True, exist_ok=True)
    print(f'録画ページ: http://127.0.0.1:{PORT}/   確認ページ: http://127.0.0.1:{PORT}/view')
    uvicorn.run(app, host='127.0.0.1', port=PORT, access_log=False)
