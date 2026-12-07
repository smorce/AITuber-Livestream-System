# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow>=11", "numpy>=2"]
# ///
"""待機動画の最後のフレームを通常姿勢にして、アバター素材を作る。

    uv run --link-mode=copy --no-project tools/build_avatar_frame.py .runtime/avatar-frame avatar/rose

- 背景は frame.png（待機動画の最後のフレーム）そのもの。通常姿勢は何も重ねない透明画像。
  切り替えの瞬間に、待機動画と同じ絵になる。
- 口・目閉じ・身ぶりは、画像生成で frame を編集した画像から「変わった部分」だけを切り出し、
  縁をぼかした部品として frame に重ねる。生成画像は全体の描き直しが混ざるため、それ以外は使わない。
- 生成画像は位置・大きさ・色が少しずれるため、変わっていない部分で frame に合わせてから切り出す。
"""
import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image

GESTURES = ['deny', 'palm_up', 'emphasis']
# frame（480×480）上の範囲 (x0, y0, x1, y1)
FACE = (150, 60, 330, 260)          # 位置合わせに使う顔まわり
EYES = (170, 150, 310, 205)
MOUTH = (200, 190, 280, 245)
KEEP = (180, 140, 300, 250)         # 身ぶりの切り出しで除く顔の中心（目・鼻・口）
DIFF = 38                           # これより色が違えば「変わった」とみなす（RGB差の合計をぼかした値）


def load(path, size):
    image = Image.open(path).convert('RGB')
    return np.asarray(image.resize((size, size), Image.LANCZOS), dtype=np.float32)


def box_mean(values, size):
    padded = np.pad(values, size // 2, mode='edge')
    total = np.pad(padded.cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    h, w = values.shape
    return (total[size:size + h, size:size + w] - total[:h, size:size + w]
            - total[size:size + h, :w] + total[:h, :w]) / size ** 2


def blur(values, radius):
    for _ in range(3):
        values = box_mean(values, 2 * radius + 1)
    return values


def warp(image, scale, dx, dy):
    """中心基準で scale 倍し、(dx, dy) だけ動かした画像。"""
    size = image.shape[0]
    pil = Image.fromarray(np.clip(image, 0, 255).astype(np.uint8))
    c = size / 2
    # 出力座標 → 入力座標 の変換（PILのaffineは逆写像）
    coeffs = (1 / scale, 0, c - (c + dx) / scale, 0, 1 / scale, c - (c + dy) / scale)
    return np.asarray(pil.transform((size, size), Image.AFFINE, coeffs, Image.BICUBIC), dtype=np.float32)


def align(frame, image):
    """顔まわりが frame に最もよく重なる scale・dx・dy で image を変形する。"""
    x0, y0, x1, y1 = FACE
    ref = frame[y0:y1, x0:x1].mean(axis=2)
    best = None
    for scale in np.arange(0.96, 1.041, 0.01):
        for dy in range(-8, 9, 2):
            for dx in range(-8, 9, 2):
                cand = warp(image, scale, dx, dy)[y0:y1, x0:x1].mean(axis=2)
                err = float(np.mean((cand - ref) ** 2))
                if best is None or err < best[0]:
                    best = (err, scale, dx, dy)
    _, scale, dx, dy = best
    for ddy in (-1, 0, 1):
        for ddx in (-1, 0, 1):
            cand = warp(image, scale, dx + ddx, dy + ddy)[y0:y1, x0:x1].mean(axis=2)
            err = float(np.mean((cand - ref) ** 2))
            if err < best[0]:
                best = (err, scale, dx + ddx, dy + ddy)
    _, scale, dx, dy = best
    return warp(image, scale, dx, dy), (round(float(scale), 3), dx, dy)


def match_colors(frame, image, unchanged):
    """変わっていない画素どうしで1次式の色補正を当てはめ、image 全体に掛ける。"""
    feats = lambda px: np.concatenate([np.full((len(px), 1), 255.0), px], axis=1)
    mix = np.linalg.lstsq(feats(image[unchanged]), frame[unchanged], rcond=None)[0]
    return np.clip(feats(image.reshape(-1, 3)) @ mix, 0, 255).reshape(image.shape)


def changed(frame, image, region=None, exclude=None, grow=6, min_area=150, largest=False):
    """frame から変わった部分の柔らかいマスク（0〜1）。"""
    diff = blur(np.abs(image - frame).sum(axis=2), 2) > DIFF
    if region:
        keep = np.zeros_like(diff)
        x0, y0, x1, y1 = region
        keep[y0:y1, x0:x1] = True
        diff &= keep
    if exclude:
        x0, y0, x1, y1 = exclude
        diff[y0:y1, x0:x1] = False
    diff = drop_specks(diff, min_area, largest)
    mask = blur(diff.astype(np.float32), grow) > 0.02
    return np.clip(blur(mask.astype(np.float32), 3) * 1.5, 0, 1)


def drop_specks(mask, min_area, largest=False):
    """面積の小さい塊（描き直しで出た細い線のずれ）を消す。largest なら最大の塊だけを残す。"""
    from collections import deque
    h, w = mask.shape
    seen = np.zeros_like(mask)
    blobs = []
    for y, x in zip(*np.nonzero(mask)):
        if seen[y, x]:
            continue
        queue, pixels = deque([(y, x)]), []
        seen[y, x] = True
        while queue:
            cy, cx = queue.popleft()
            pixels.append((cy, cx))
            for ny, nx in ((cy + 1, cx), (cy - 1, cx), (cy, cx + 1), (cy, cx - 1)):
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    queue.append((ny, nx))
        if len(pixels) >= min_area:
            blobs.append(pixels)
    if largest and blobs:
        blobs = [max(blobs, key=len)]
    out = np.zeros_like(mask)
    for pixels in blobs:
        ys, xs = zip(*pixels)
        out[list(ys), list(xs)] = True
    return out


def layer(image, mask):
    return Image.fromarray(np.dstack([image, mask * 255]).round().astype(np.uint8), 'RGBA')


def prepared(frame, path, region=None, exclude=None):
    """生成画像を読み込み、frame に位置と色を合わせる。"""
    size = frame.shape[0]
    image, fit = align(frame, load(path, size))
    rough = changed(frame, image, region, exclude)
    image = match_colors(frame, image, rough < 0.01)
    return image, fit


def main(raw, dest):
    raw, dest = Path(raw), Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    frame = np.asarray(Image.open(raw / 'frame.png').convert('RGB'), dtype=np.float32)
    size = frame.shape[0]
    Image.fromarray(frame.astype(np.uint8)).save(dest / 'background.png', optimize=True)
    empty = np.zeros((size, size), np.float32)
    report = {}

    eyes, report['neutral_eyes_closed'] = prepared(frame, raw / 'neutral_eyes_closed.png', EYES)
    eye_mask = changed(frame, eyes, EYES, grow=4, min_area=20)
    layer(frame, empty).save(dest / 'neutral.png', optimize=True)
    layer(eyes, eye_mask).save(dest / 'neutral_eyes_closed.png', optimize=True)
    poses = {'neutral': {'image': 'neutral.png', 'eyes_closed': 'neutral_eyes_closed.png'}}

    for name in GESTURES:
        if not (raw / f'{name}.png').exists():
            print(f'skip: {name}.png がありません')
            continue
        image, report[name] = prepared(frame, raw / f'{name}.png', exclude=KEEP)
        mask = changed(frame, image, exclude=KEEP, largest=True)
        layer(image, mask).save(dest / f'{name}.png', optimize=True)
        # 目を閉じた版は、身ぶりの部品に通常姿勢の閉じた目を重ねる（顔は同じなので共通にできる）。
        both = np.where(eye_mask[..., None] > mask[..., None], eyes, image)
        layer(both, np.maximum(mask, eye_mask)).save(dest / f'{name}_eyes_closed.png', optimize=True)
        poses[name] = {'image': f'{name}.png', 'eyes_closed': f'{name}_eyes_closed.png'}
        report[name + '_area'] = round(float(mask.mean()), 3)

    mouths, masks = {}, []
    for name in ('half', 'open'):
        image, report['mouth_' + name] = prepared(frame, raw / f'mouth_{name}.png', MOUTH)
        mouths[name] = image
        masks.append(changed(frame, image, MOUTH, grow=4, min_area=20, largest=True))
    ys, xs = np.nonzero(np.maximum(*masks) > 0.01)
    if not len(xs):
        raise SystemExit('口の差分が見つかりません。mouth_half / mouth_open を確認してください')
    x0, y0, x1, y1 = xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
    rect = {'x': int(x0), 'y': int(y0), 'width': int(x1 - x0), 'height': int(y1 - y0)}
    # 口の部品は同じ枠で切り出す。閉じた口は frame そのもの、縁は両方のマスクの和でぼかす。
    union = np.maximum(*masks)[y0:y1, x0:x1]
    for name, image in (('closed', frame), ('half', mouths['half']), ('open', mouths['open'])):
        layer(image[y0:y1, x0:x1], union).save(dest / f'mouth_{name}.png', optimize=True)
    for entry in poses.values():
        entry['mouth'] = dict(rect)

    manifest = {'name': dest.name, 'size': {'width': size, 'height': size},
                'view': {'x': 0, 'y': 0, 'width': size, 'height': size},
                'background': 'background.png', 'poses': poses,
                'mouths': {'closed': 'mouth_closed.png', 'half': 'mouth_half.png', 'open': 'mouth_open.png'}}
    (dest / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print('位置合わせ（倍率, dx, dy）と身ぶりの面積:', report)
    print('口の領域:', rect)


if __name__ == '__main__':
    main(*sys.argv[1:3])
