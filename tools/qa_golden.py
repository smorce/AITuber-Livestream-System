# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow>=11", "numpy>=2"]
# ///
"""検査で引っかかった所に人の判定を付けて、検出器の正解データ（tests/fixtures/transition_qa）に足す。

    uv run --link-mode=copy --no-project --with pillow --with numpy python -m tools.qa_golden \
        --report 検査の出力フォルダ --frames コマのフォルダ --front 正面.png --source fist_B \
        --ok 2,4,10 --ng 7 --small 12 --known "2=誤検出: 無地の陰影"

spots.png の番号で判定を渡す。番号を挙げなかった所は、検査が出した判定（ng / small）が正しいとみなす。
--ok は「ずれではない」、--ng / --small は判定の付け替え。--known は今の検出器では直せない既知の外れ
（テストでは strict な xfail になり、直れば気づける）。同じ --source を足し直すと、前のものと入れ替わる。
"""
import argparse
import json
from pathlib import Path

import numpy as np

GOLDEN = Path(__file__).resolve().parent.parent / 'tests' / 'fixtures' / 'transition_qa'
HALF = 24       # 切り出す大きさの半分（px）。検出器の窓とさがす範囲が収まる大きさ


def crop(image, x, y):
    """(x, y) のまわり 48px 四方。画像の端では内側へずらし、(x, y) が切り出しの中のどこかを返す。"""
    h, w = image.shape[:2]
    cx, cy = min(max(x, HALF), w - HALF), min(max(y, HALF), h - HALF)
    return image[cy - HALF:cy + HALF, cx - HALF:cx + HALF], [x - cx + HALF, y - cy + HALF]


def add_cases(report, frames, front, golden=GOLDEN, source='', ok=(), ng=(), small=(), known=None):
    """report（検査の出力）の全部の指摘を、判定付きで golden に足す。返り値は足した数。"""
    from PIL import Image

    report, frames, golden = Path(report), Path(frames), Path(golden)
    known = known or {}
    result = json.loads((report / 'result.json').read_text(encoding='utf-8'))
    names = result.get('names') or [str(i) for i in range(len(result['frames']))]
    base = np.asarray(Image.open(front).convert('RGB'))
    labels_path, data_path = golden / 'labels.json', golden / 'golden.npz'
    labels = json.loads(labels_path.read_text(encoding='utf-8')) if labels_path.exists() else []
    if data_path.exists():
        data = np.load(data_path)
        stored = {k: list(data[k]) for k in ('original', 'composite', 'mask')}
    else:
        stored = {'original': [], 'composite': [], 'mask': []}
    keep = [i for i, c in enumerate(labels) if c['source'] != source]
    labels = [labels[i] for i in keep]
    stored = {k: [v[i] for i in keep] for k, v in stored.items()}
    cache = {}
    for number, spot in enumerate(result['spots'], 1):
        name = names[spot['frame']]
        if name not in cache:
            image = Image.open(frames / f'{name}.png').convert('RGB')
            if image.size != (base.shape[1], base.shape[0]):
                image = image.resize((base.shape[1], base.shape[0]), Image.LANCZOS)
            cache[name] = (np.asarray(image), np.load(frames / f'{name}_mask.npy'))
        composite, mask = cache[name]
        for key, image in (('original', base), ('composite', composite), ('mask', mask.astype(np.float32))):
            piece, at = crop(image, spot['x'], spot['y'])
            stored[key].append(piece)
        expect = 'ok' if number in ok else 'ng' if number in ng else 'small' if number in small else spot['level']
        case = {'id': number, 'source': source, 'frame': name, 'x': spot['x'], 'y': spot['y'], 'at': at,
                'expect': expect}
        if number in known:
            case['known'] = known[number]
        labels.append(case)
    golden.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(data_path, **{k: np.stack(v) for k, v in stored.items()})
    labels_path.write_text(json.dumps(labels, ensure_ascii=False, indent=1), encoding='utf-8')
    return len(result['spots'])


def numbers(text):
    return {int(n) for n in text.split(',') if n.strip()} if text else set()


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--report', required=True)
    parser.add_argument('--frames', required=True)
    parser.add_argument('--front', required=True)
    parser.add_argument('--source', required=True, help='この検査の名前（例: fist_B）')
    parser.add_argument('--golden', default=str(GOLDEN))
    parser.add_argument('--ok', default='')
    parser.add_argument('--ng', default='')
    parser.add_argument('--small', default='')
    parser.add_argument('--known', action='append', default=[], help='"番号=理由"。何度でも指定できる')
    args = parser.parse_args()
    known = {int(k): v for k, v in (item.split('=', 1) for item in args.known)}
    count = add_cases(args.report, args.frames, args.front, args.golden, args.source,
                      numbers(args.ok), numbers(args.ng), numbers(args.small), known)
    print(f'{args.source}: {count} か所を正解データに足しました')


if __name__ == '__main__':
    main()
