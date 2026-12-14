# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow>=11", "numpy>=2"]
# ///
"""待機動画の最後のフレームを通常姿勢にして、アバター素材を作る。

    uv run --link-mode=copy --no-project tools/build_avatar_frame.py .runtime/avatar53/raw avatar/rose

- 背景は frame.png（待機動画の最後のフレーム）そのもの。通常の頭（neutral）は何も重ねない。
  切り替えの瞬間に、待機動画と同じ絵になる。
- 部品は「姿勢」の1層。姿勢ごとに、frame に重ねる部品と、顔（目閉じ・半目・目線・口）を持つ。
  身ぶりの姿勢（腕だけを変えた絵）は frame の顔をそのまま使う。頭や表情も変えた姿勢は自分の顔を持つ。
  頭を動かした絵は、frame 全体で位置を合わせ、変わった所（頭・髪・首・腕）をまとめて切り出す。
- 口・目閉じ・身ぶりは、画像生成で frame を編集した画像から「変わった部分」だけを切り出し、
  縁をぼかした部品として frame に重ねる。生成画像は全体の描き直しが混ざるため、それ以外は使わない。
- 生成画像は位置・大きさ・色が少しずれるため、変わっていない部分で frame に合わせてから切り出す。
"""
import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image

try:
    import cv2
except ImportError:
    cv2 = None

GESTURES = ['deny', 'palm_up', 'emphasis', 'wave', 'hand_chest', 'shrug', 'think', 'fist', 'thanks']
# 身ぶりの姿勢のコマ：'' が完成形、'_in' が動き始め（入るときと正面へ戻るときに挟む）、'_b' が保持中の小さな変化。
FRAMES = ['', '_in', '_b']
# 頭や表情も変える姿勢（自分の顔を持つ）。
FACED = ['nod', 'tilt_left', 'tilt_right', 'smile', 'think_tilt', 'hand_chest_smile', 'palm_up_tilt',
         'emphasis_smile', 'wave_smile', 'cheek_smile', 'look_away', 'cross_arms_away', 'cross_arms',
         'surprised', 'troubled', 'smile_tilt']
# LLMのタグ → 候補の姿勢（同じタグが続くと順に使う）。calm はタグのない区切りで選ぶ姿勢。
TAGS = {
    'deny': ['deny'], 'palm_up': ['palm_up', 'palm_up_tilt'], 'emphasis': ['emphasis', 'emphasis_smile'],
    'wave': ['wave', 'wave_smile'], 'hand_chest': ['hand_chest', 'hand_chest_smile'], 'shrug': ['shrug'],
    'think': ['think', 'think_tilt'], 'fist': ['fist'], 'thanks': ['thanks'],
    'smile': ['smile', 'smile_tilt', 'hand_chest_smile'], 'shy': ['cheek_smile', 'look_away'],
    'cross_arms': ['cross_arms', 'cross_arms_away'], 'surprised': ['surprised'], 'troubled': ['troubled'],
}
CALM = ['neutral', 'tilt_left', 'tilt_right', 'nod', 'hand_chest', 'palm_up_tilt']
# frame（480×480）上の範囲 (x0, y0, x1, y1)
FACE = (150, 60, 330, 260)          # 位置合わせに使う顔まわり
EYES = (170, 150, 310, 205)
MOUTH = (200, 190, 280, 245)
KEEP = (180, 140, 300, 250)         # 身ぶりの切り出しで除く顔の中心（目・鼻・口）
WHOLE = (0, 0, 480, 480)
GAZES = ('left', 'right', 'down')      # 目線をそらした目（画像の左・右・下）
VOWEL_MOUTHS = ('i', 'u', 'o')       # 「あ」は open、「え」は half を使う
ROUND_MOUTHS = ('u', 'o')            # 丸い口は表示しない（絵は残し、同じ顔の「い」を参照する）
DIFF = 38                           # これより色が違えば「変わった」とみなす（RGB差の合計をぼかした値）


def load(path, size):
    with Image.open(path) as source:
        image = source if source.mode == 'RGB' else source.convert('RGB')
        if image.size != (size, size):
            image = image.resize((size, size), Image.LANCZOS)
        return np.asarray(image, dtype=np.float32)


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
    pil = Image.fromarray(np.clip(image, 0, 255).astype(np.uint8))
    return np.asarray(_warp(pil, scale, dx, dy), dtype=np.float32)


def _warp(pil, scale, dx, dy, output_size=None):
    size = pil.height
    c = size / 2
    # 出力座標 → 入力座標 の変換（PILのaffineは逆写像）
    coeffs = (1 / scale, 0, c - (c + dx) / scale, 0, 1 / scale, c - (c + dy) / scale)
    return pil.transform(output_size or (size, size), Image.AFFINE, coeffs, Image.BICUBIC)


def align(frame, image, region=FACE):
    """region（既定は顔まわり）が frame に最もよく重なる scale・dx・dy で image を変形する。"""
    x0, y0, x1, y1 = region
    ref = frame[y0:y1, x0:x1].mean(axis=2)
    pil = Image.fromarray(np.clip(image, 0, 255).astype(np.uint8))
    x_start, x_stop, _ = slice(x0, x1).indices(pil.height)
    y_start, y_stop, _ = slice(y0, y1).indices(pil.height)
    box = (x_start, y_start, max(x_start, x_stop), max(y_start, y_stop))
    extent = (max(1, box[2]), max(1, box[3]))

    def score(scale, dx, dy):
        # 原点は維持して右端と下端だけを切り詰め、全体と同じ座標で補間する。
        candidate = _warp(pil, scale, dx, dy, extent)
        cand = np.asarray(candidate.crop(box), dtype=np.float32).mean(axis=2)
        return float(np.mean((cand - ref) ** 2))

    best = None
    for scale in np.arange(0.96, 1.041, 0.01):
        for dy in range(-8, 9, 2):
            for dx in range(-8, 9, 2):
                err = score(scale, dx, dy)
                if best is None or err < best[0]:
                    best = (err, scale, dx, dy)
    _, scale, dx, dy = best
    for ddy in (-1, 0, 1):
        for ddx in (-1, 0, 1):
            err = score(scale, dx + ddx, dy + ddy)
            if err < best[0]:
                best = (err, scale, dx + ddx, dy + ddy)
    _, scale, dx, dy = best
    return np.asarray(_warp(pil, scale, dx, dy), dtype=np.float32), (round(float(scale), 3), dx, dy)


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
    if cv2 is not None and mask.dtype == bool and mask.size:
        # SAUF は走査順で採番するため、同じ面積なら従来どおり先に現れた塊が残る。
        _, labels, stats, _ = cv2.connectedComponentsWithStatsWithAlgorithm(
            mask.view(np.uint8), 4, cv2.CV_32S, cv2.CCL_SAUF)
        areas = stats[:, cv2.CC_STAT_AREA]
        keep = areas >= min_area
        keep[0] = False
        if largest and keep.any():
            biggest = np.argmax(np.where(keep, areas, -1))
            return labels == biggest
        return keep[labels]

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


def fill_holes(mask):
    """外側とつながっていない穴を埋める（頭を傾けた絵で、新旧の髪が偶然重なった所も部品に含める）。"""
    if cv2 is not None and mask.dtype == bool and mask.size:
        # 1px の外枠から流し込むと、四辺の空白をまとめてたどれる。
        padded = np.pad(mask.view(np.uint8), 1)
        cv2.floodFill(padded, None, (0, 0), 2, flags=4)
        return padded[1:-1, 1:-1] != 2

    from collections import deque
    h, w = mask.shape
    outside = np.zeros_like(mask)
    queue = deque()
    for y in range(h):
        for x in range(w):
            if (y in (0, h - 1) or x in (0, w - 1)) and not mask[y, x]:
                outside[y, x] = True
                queue.append((y, x))
    while queue:
        cy, cx = queue.popleft()
        for ny, nx in ((cy + 1, cx), (cy - 1, cx), (cy, cx + 1), (cy, cx - 1)):
            if 0 <= ny < h and 0 <= nx < w and not mask[ny, nx] and not outside[ny, nx]:
                outside[ny, nx] = True
                queue.append((ny, nx))
    return ~outside


def grown(box, pad):
    x0, y0, x1, y1 = box
    return (max(0, x0 - pad), max(0, y0 - pad), x1 + pad, y1 + pad)


def prepared(frame, path, region=None, exclude=None, fit=FACE):
    """生成画像を読み込み、frame に位置（fit の範囲で）と色を合わせる。"""
    size = frame.shape[0]
    image, fit = align(frame, load(path, size), fit)
    rough = changed(frame, image, region, exclude)
    # 変わっていない画素が少なすぎると色の当てはめが崩れる（全体を描き直した絵）。その場合は色を合わせない。
    if (rough < 0.01).mean() >= 0.2:
        image = match_colors(frame, image, rough < 0.01)
    return image, fit


def composite(base, image, mask):
    return base * (1 - mask[..., None]) + image * mask[..., None]


def round_as_i(mouths):
    """う・おの参照を、同じ顔の「い」の絵にする。「い」がない顔はそのまま。"""
    if 'i' not in mouths:
        return mouths
    return {state: mouths['i'] if state in ROUND_MOUTHS else file for state, file in mouths.items()}


def face_parts(raw, dest, name, base, report):
    """頭 name の目閉じ・半目・口を、その頭の絵 base から切り出す。

    口は 閉じる・半分（「え」）・開く（「あ」）が必須。母音の口 i・u・o は生成画像があれば加える。
    """
    prefix = '' if name == 'neutral' else name + '_'
    entry = {'eyes': {}}
    pad = 0 if name == 'neutral' else 20      # 頭を動かした絵は目・口の位置も少し動く
    for state in ('closed', 'half', *GAZES):
        path = raw / f'{name}_eyes_{state}.png'
        if not path.exists():
            continue
        eyes, report[path.stem] = prepared(base, path, grown(EYES, pad))
        mask = changed(base, eyes, grown(EYES, pad), grow=4, min_area=20)
        layer(eyes, mask).save(dest / f'{name}_eyes_{state}.png', optimize=True)
        entry['eyes'][state] = f'{name}_eyes_{state}.png'
    mouths, masks = {}, []
    x0, y0, x1, y1 = grown(MOUTH, pad)
    region = (x0, MOUTH[1] - 5, x1, y1)              # 上は目にかからないよう広げない
    for state in ('half', 'open', *VOWEL_MOUTHS):
        path = raw / f'{prefix}mouth_{state}.png'
        if state in VOWEL_MOUTHS and not path.exists():
            continue
        image, report[path.stem] = prepared(base, path, region)
        mouths[state] = image
        masks.append(changed(base, image, region, grow=4, min_area=20, largest=True))
    union = np.maximum.reduce(masks)
    ys, xs = np.nonzero(union > 0.01)
    if not len(xs):
        raise SystemExit(f'{name} の口の差分が見つかりません。{prefix}mouth_half / {prefix}mouth_open を確認してください')
    x0, y0, x1, y1 = xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
    entry['mouth'] = {'x': int(x0), 'y': int(y0), 'width': int(x1 - x0), 'height': int(y1 - y0)}
    # 口の部品は同じ枠で切り出す。閉じた口はその頭の絵そのもの、縁は両方のマスクの和でぼかす。
    union = union[y0:y1, x0:x1]
    entry['mouths'] = {}
    for state, image in (('closed', base), *mouths.items()):
        layer(image[y0:y1, x0:x1], union).save(dest / f'{prefix}mouth_{state}.png', optimize=True)
        entry['mouths'][state] = f'{prefix}mouth_{state}.png'
    entry['mouths'] = round_as_i(entry['mouths'])
    return entry


def faced_patch(frame, raw, name, report):
    """頭や表情も変えた姿勢の部品。frame 全体で位置を合わせ、変わった所をまとめて（穴を埋めて）切り出す。"""
    image, report[name] = prepared(frame, raw / f'{name}.png', WHOLE, fit=WHOLE)
    diff = blur(np.abs(image - frame).sum(axis=2), 2) > DIFF
    diff = fill_holes(drop_specks(diff, 60))
    mask = blur(diff.astype(np.float32), 6) > 0.02
    return image, np.clip(blur(mask.astype(np.float32), 3) * 1.5, 0, 1)


def main(raw, dest):
    raw, dest = Path(raw), Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    frame = np.asarray(Image.open(raw / 'frame.png').convert('RGB'), dtype=np.float32)
    size = frame.shape[0]
    Image.fromarray(frame.astype(np.uint8)).save(dest / 'background.png', optimize=True)
    report = {}
    faces = {'neutral': face_parts(raw, dest, 'neutral', frame, report)}
    poses = {'neutral': {'image': None, 'face': 'neutral'}}

    for name in FACED:
        if not (raw / f'{name}.png').exists():
            print(f'skip: {name}.png がありません')
            continue
        image, mask = faced_patch(frame, raw, name, report)
        layer(image, mask).save(dest / f'{name}.png', optimize=True)
        try:
            faces[name] = face_parts(raw, dest, name, composite(frame, image, mask), report)
        except (FileNotFoundError, SystemExit) as error:
            print(f'skip: {name} の顔がそろっていません（{error}）')
            continue
        poses[name] = {'image': f'{name}.png', 'face': name}
        report[name + '_area'] = round(float(mask.mean()), 3)
        # 中割（正面との中間の絵）。口を閉じ目を開けた絵だけを短い間出すので、顔は持たない。
        if (raw / f'{name}_in.png').exists():
            image, mask = faced_patch(frame, raw, name + '_in', report)
            layer(image, mask).save(dest / f'{name}_in.png', optimize=True)
            poses[name + '_in'] = {'image': f'{name}_in.png', 'face': None}
            poses[name]['in'] = name + '_in'

    for name in GESTURES:
        if not (raw / f'{name}.png').exists():
            print(f'skip: {name}.png がありません')
            continue
        for suffix in FRAMES:
            path = raw / f'{name}{suffix}.png'
            if not path.exists():
                continue
            image, report[name + suffix] = prepared(frame, path, exclude=KEEP)
            mask = changed(frame, image, exclude=KEEP, largest=True)
            layer(image, mask).save(dest / f'{name}{suffix}.png', optimize=True)
            poses[name + suffix] = {'image': f'{name}{suffix}.png', 'face': 'neutral'}
        for key, suffix in (('in', '_in'), ('b', '_b')):
            if name + suffix in poses:
                poses[name][key] = name + suffix

    tags = {tag: [n for n in names if n in poses] for tag, names in TAGS.items()}
    manifest = {'name': dest.name, 'size': {'width': size, 'height': size},
                'view': {'x': 0, 'y': 0, 'width': size, 'height': size},
                'background': 'background.png', 'faces': faces, 'poses': poses,
                'tags': {tag: names for tag, names in tags.items() if names},
                'calm': [n for n in CALM if n in poses]}
    (dest / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print('位置合わせ（倍率, dx, dy）と部品の面積:', report)
    files = 1 + sum(bool(p['image']) for p in poses.values()) \
        + sum(len(f['eyes']) + len(f['mouths']) for f in faces.values())
    print('素材の枚数:', files)


if __name__ == '__main__':
    main(*sys.argv[1:3])
