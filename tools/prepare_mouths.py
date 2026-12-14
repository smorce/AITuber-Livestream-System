# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow"]
# ///
"""用意された口の絵（口を中心に長方形で切り出した絵）を、動画に重ねる透過 PNG にする。

- 口のまわりだけを残し、外側へ透明にぼかす。長方形の下の角に入るあごの線や襟は消す
  （顔が動くと、体や首とずれて見えるため）。
- 画面 480×480 での大きさに縮める（720×720 の動画から切り出した絵なら 480/720 倍）。
- 絵の中心が口の位置（tools/mouth_track.py の x, y）に来る。
"""
import argparse
from collections import Counter
from io import BytesIO
import json
from pathlib import Path

import numpy as np
from PIL import Image

# 残す楕円（絵の幅・高さに対する割合）。inner の内側は不透明、outer の外側は透明。
# 「ロゼの口パク」（112×48）では、口は x 34〜78・y 5〜44、あごの線は下端で x 32 より左と 80 より右。
CENTER = (0.5, 0.5)
INNER = (0.268, 0.417)
OUTER = (0.33, 0.5)
# 口の形（web/avatar-core.js の closed・a・i・u・e・o）と、ロゼの口パクの絵の対応。ん・無音は閉じ。
SHAPES = {'closed': '口パク_01_ん・無音_閉じ.jpg', 'a': '口パク_04_あ.jpg', 'i': '口パク_02_い.jpg',
          'u': '口パク_05_う・お.jpg', 'e': '口パク_03_え.jpg', 'o': '口パク_05_う・お.jpg'}
# 丸い口（う・お）は表示しない。絵は作って残すが、参照は「い」の絵にする。
ROUND_AS_I = ('u', 'o')


def feather(width, height):
    ys = np.arange(height, dtype=np.float32)[:, None]
    xs = np.arange(width, dtype=np.float32)[None, :]
    u, v = (xs + 0.5) / width - CENTER[0], (ys + 0.5) / height - CENTER[1]
    inner = np.hypot(u / INNER[0], v / INNER[1])
    outer = np.hypot(u / OUTER[0], v / OUTER[1])
    # 同じ向きでは inner と outer は距離に比例するので、outer=1 の点で inner は edge になる。
    edge = np.where(outer > 1e-6, inner / np.maximum(outer, 1e-6), 2.0)
    alpha = np.clip((edge - inner) / np.maximum(edge - 1, 1e-6), 0, 1)
    return alpha * alpha * (3 - 2 * alpha)


def prepare(image, scale):
    rgb = np.asarray(image if image.mode == 'RGB' else image.convert('RGB'), np.float32)
    h, w = rgb.shape[:2]
    alpha = feather(w, h)
    # 縮めるときに透明な部分の色が混ざらないよう、色に透明度を掛けてから縮める。
    size = (round(w * scale), round(h * scale))
    planes = [Image.fromarray(rgb[..., c] * alpha, 'F').resize(size, Image.LANCZOS) for c in range(3)]
    a = np.asarray(Image.fromarray(alpha, 'F').resize(size, Image.LANCZOS))
    a = np.clip(a, 0, 1)
    color = np.stack([np.asarray(p) for p in planes], -1) / np.maximum(a[..., None], 1e-6)
    out = np.dstack([np.clip(color, 0, 255), a * 255])
    out[a < 1 / 255] = 0
    return Image.fromarray(np.round(out).astype(np.uint8), 'RGBA')


def build(source, out, shapes=SHAPES, scale=480 / 720):
    source, out = Path(source), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    uses = Counter(shapes.values())
    cache = {}
    for shape, file in shapes.items():
        path, target = source / file, out / f'{shape}.png'
        if uses[file] == 1:
            with Image.open(path) as image:
                prepare(image, scale).save(target)
            continue
        # 入出力が同じ場所なら、途中で上書きされた入力を読み直す。
        status = path.stat()
        version = (status.st_dev, status.st_ino, status.st_size, status.st_mtime_ns, status.st_ctime_ns)
        cached = cache.get(path)
        if cached is None or cached[0] != version:
            with Image.open(path) as image, BytesIO() as buffer:
                prepare(image, scale).save(buffer, format='PNG')
                cached = cache[path] = (version, buffer.getvalue())
        target.write_bytes(cached[1])
    shown = {shape: 'i' if shape in ROUND_AS_I and 'i' in shapes else shape for shape in shapes}
    return {shape: f'{out.name}/{shown[shape]}.png' for shape in shapes}


def main():
    parser = argparse.ArgumentParser(description='口の絵を、動画に重ねる透過 PNG にする')
    parser.add_argument('source', help='口の絵のフォルダー')
    parser.add_argument('out', help='書き出し先のフォルダー')
    parser.add_argument('--scale', type=float, default=480 / 720, help='画面 480 での大きさへの倍率')
    args = parser.parse_args()
    print(json.dumps(build(args.source, args.out, scale=args.scale), ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
