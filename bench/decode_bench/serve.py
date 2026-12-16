"""復号の計測ページを http://127.0.0.1:17870/ で出す。結果は .runtime/decode-bench/results-<時刻>.json に保存する。

/      : 復号だけの計測（index.html）
/load  : 本番のページと同じ負荷（ブラウン管の効果・合成・枠・待機動画）を段階的に足す計測（load.html）
/idle  : 頭出ししてから流し始めるまでの待ちを変える計測（idle.html）
/player: 本番の再生コード（web/avatar-*.js）と素材（avatar/）をそのまま使い、テレビのページなしで発話を流す計測（player.html）

先に bench/decode_bench/make_videos.py で動画を用意しておく。本番のサーバー（17863）とは別に動く。
"""
import json
import re
import time
from pathlib import Path

import uvicorn
from starlette.applications import Starlette
from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / '.runtime/decode-bench'
HERE = Path(__file__).parent
TV = ROOT / 'ブラウン管TV_配信プラットフォーム.html'
ASSETS = {
    'frame.png': ROOT / 'ブラウン管TVの枠.png',
    'idle.mp4': ROOT / '待機A：髪に触れて微笑むロゼ.mp4',
    'mouth.png': ROOT / 'avatar/rose/videos/口/a.png',
}


def html(name):
    async def page(request):
        return FileResponse(HERE / name, headers={'Cache-Control': 'no-store'})
    return page


async def asset(request):
    path = ASSETS.get(request.path_params['name'])
    return FileResponse(path) if path else JSONResponse({}, status_code=404)


async def crt(request):
    """本番のページのブラウン管の効果のシェーダー（vert・frag）をそのまま渡す。"""
    text = TV.read_text(encoding='utf-8')
    return JSONResponse({key: re.search(rf'const {key}=`(.*?)`;', text, re.S).group(1) for key in ('vert', 'frag')})


async def result(request):
    data = await request.json()
    path = OUT / time.strftime('results-%Y%m%d-%H%M%S.json')
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding='utf-8')
    return JSONResponse({'saved': str(path.relative_to(ROOT))})


app = Starlette(routes=[
    Route('/', html('index.html')),
    Route('/load', html('load.html')),
    Route('/idle', html('idle.html')),
    Route('/player', html('player.html')),
    Route('/crt.json', crt),
    Route('/assets/{name}', asset),
    Route('/result', result, methods=['POST']),
    Mount('/videos', StaticFiles(directory=OUT)),
    Mount('/web', StaticFiles(directory=ROOT / 'web')),
    Mount('/avatar', StaticFiles(directory=ROOT / 'avatar')),
])

if __name__ == '__main__':
    uvicorn.run(app, host='127.0.0.1', port=17870, access_log=False)
