# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow>=11", "numpy>=2"]
# ///
"""画像生成で作った素材（1536×1024・緑背景）を、アバター描画用の素材一覧へ変換する。

    uv run --link-mode=copy --no-project tools/build_avatar.py .runtime/avatar-raw avatar/rose

- 人物は緑背景を抜いて透過PNGにする。
- raw/reference.png（待機動画の最終フレーム）があれば、人物の色合いをそれに合わせ、壁もその壁から作り直し、
  壁に落ちる影を各姿勢に焼き込む。
  待機動画とアバターの切り替えで、色・明るさ・影が変わらないようにするため。
- 各姿勢・目閉じ版は、顔がneutralと重なるように平行移動する（口の部品を共用するため）。
- 口はneutral・mouth_half・mouth_openの差分から共通の差し替え領域を求め、縁をぼかした3枚に切り出す。
"""
import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image

STAGE = (1280, 720)
PERSON_SCALE = STAGE[1] / 1024          # 1536×1024 → 1080×720
PERSON_X = (STAGE[0] - round(1536 * PERSON_SCALE)) // 2
GESTURES = ['deny', 'palm_up', 'emphasis']
# TVに渡す表示範囲（舞台座標）。待機動画Aのフレームと顔を画像照合して、同じ構図になる位置に合わせた。
VIEW = {'x': 277, 'y': 0, 'width': 720, 'height': 720}
FACE = (600, 230, 940, 560)              # 生成画像上で顔を探す範囲 (x0, y0, x1, y1)
MOUTH_SEARCH = (660, 380, 860, 560)
MOUTH_PAD = 18
MOUTH_BLUR = 9                           # 差分を平均して、編集で生じた細い線状の差を除く
FEATHER = 12
MAX_SHIFT = 32


def rgb(path):
    image = Image.open(path).convert('RGB')
    if image.size != (1536, 1024):
        image = image.resize((1536, 1024), Image.LANCZOS)
    return np.asarray(image, dtype=np.float32)


def key_green(pixels, box=None):
    """緑背景の透過と、縁の緑かぶりの除去。"""
    def excess(edge):
        return (edge[..., 1] - np.maximum(edge[..., 0], edge[..., 2])).ravel()

    border = np.concatenate([excess(edge) for edge in
                             (pixels[:8], pixels[-8:], pixels[:, :8], pixels[:, -8:])])
    full = np.percentile(border, 50)
    if box is not None:
        x0, y0, x1, y1 = box
        pixels = pixels[y0:y1, x0:x1]
    r, g, b = pixels[..., 0], pixels[..., 1], pixels[..., 2]
    rb = np.maximum(r, b)
    green = g - rb
    alpha = np.clip((full * 0.75 - green) / (full * 0.75 - 24), 0, 1)
    out = np.empty((*pixels.shape[:2], pixels.shape[2] + 1), dtype=np.result_type(pixels, alpha))
    out[..., :-1] = pixels
    out[..., 1] = np.where(green > 0, rb, g)
    out[..., -1] = alpha * 255
    return out


def best_shift(reference, image, box):
    """reference の box 内の絵に最もよく重なる image の平行移動量 (dx, dy)。"""
    x0, y0, x1, y1 = box
    ref = reference[y0:y1, x0:x1].mean(axis=2)
    gray = image.mean(axis=2)
    best = (np.inf, 0, 0)
    for step, center in ((4, (0, 0)), (1, None)):
        cx, cy = center if center else (best[1], best[2])
        span = MAX_SHIFT if step == 4 else 4
        for dy in range(cy - span, cy + span + 1, step):
            for dx in range(cx - span, cx + span + 1, step):
                cand = gray[y0 + dy:y1 + dy, x0 + dx:x1 + dx]
                err = float(np.mean((cand - ref) ** 2))
                if err < best[0]:
                    best = (err, dx, dy)
    return best[1], best[2]


def shift(image, dx, dy):
    """(dx, dy) にある絵を原点へ戻す。はみ出した部分は透明。"""
    out = np.zeros_like(image)
    h, w = image.shape[:2]
    ys, yd = (slice(dy, h), slice(0, h - dy)) if dy >= 0 else (slice(0, h + dy), slice(-dy, h))
    xs, xd = (slice(dx, w), slice(0, w - dx)) if dx >= 0 else (slice(0, w + dx), slice(-dx, w))
    out[yd, xd] = image[ys, xs]
    return out


def to_stage(rgba):
    image = Image.fromarray(rgba.astype(np.uint8, copy=False), 'RGBA')
    image = image.resize((round(1536 * PERSON_SCALE), STAGE[1]), Image.LANCZOS)
    stage = Image.new('RGBA', STAGE, (0, 0, 0, 0))
    stage.paste(image, (PERSON_X, 0))
    return stage


def box_mean(values, size):
    padded = np.pad(values, size // 2, mode='edge')
    total = padded.cumsum(0).cumsum(1)
    total = np.pad(total, ((1, 0), (1, 0)))
    h, w = values.shape
    return (total[size:size + h, size:size + w] - total[:h, size:size + w]
            - total[size:size + h, :w] + total[:h, :w]) / size ** 2


def mouth_box(neutral, variants):
    x0, y0, x1, y1 = MOUTH_SEARCH
    mask = np.zeros((y1 - y0, x1 - x0), bool)
    for image in variants:
        diff = np.abs(image[y0:y1, x0:x1] - neutral[y0:y1, x0:x1]).sum(axis=2)
        mask |= box_mean(diff, MOUTH_BLUR) > 120
    ys, xs = np.nonzero(mask)
    if not len(xs):
        raise SystemExit('口の差分が見つかりません。mouth_half / mouth_open を確認してください')
    return (x0 + xs.min() - MOUTH_PAD, y0 + ys.min() - MOUTH_PAD, x0 + xs.max() + MOUTH_PAD + 1, y0 + ys.max() + MOUTH_PAD + 1)


def feathered(rgba):
    h, w = rgba.shape[:2]
    ramp = lambda n: np.minimum(np.minimum(np.arange(n) + 1, np.arange(n)[::-1] + 1) / FEATHER, 1)
    out = rgba.copy()
    out[..., 3] *= np.outer(ramp(h), ramp(w))
    return out


def view_of(stage, size):
    """舞台座標の画像から、TVに映る範囲を size×size に縮小して取り出す。"""
    crop = stage.crop((VIEW['x'], VIEW['y'], VIEW['x'] + VIEW['width'], VIEW['y'] + VIEW['height']))
    return np.asarray(crop.resize((size, size), Image.LANCZOS), dtype=np.float32)


def blur(values, radius):
    out = values
    for _ in range(3):  # 箱フィルタ3回でガウスぼかしに近づける
        out = box_mean(out, 2 * radius + 1)
    return out


def tone_curves(source, target):
    """source の色分布を target に合わせる、チャンネルごとの256段の変換表（ヒストグラム一致）。"""
    levels = np.arange(256)
    curves = []
    for c in range(3):
        src_cdf = np.searchsorted(np.sort(source[:, c]), levels, side='right') / len(source)
        tgt = np.sort(target[:, c])
        curves.append(np.interp(src_cdf, (np.arange(len(tgt)) + 0.5) / len(tgt), tgt))
    return np.stack(curves, axis=1)


def features(rgb):
    """色補正の1次式に使う項（1, r, g, b）。"""
    return np.concatenate([np.full((len(rgb), 1), 255.0), rgb], axis=1)


def apply_curves(rgba, curves):
    out = rgba.copy()
    for c in range(3):
        out[..., c] = np.interp(rgba[..., c], np.arange(256), curves[:, c])
    return out


class Grade:
    """待機動画の最終フレームに合わせる色補正と、壁の影の形。"""

    def __init__(self, reference, neutral_stage, background_stage):
        size = reference.shape[0]
        person = view_of(neutral_stage, size)
        alpha = person[..., 3] / 255
        inside = blur(alpha, 2) > 0.99
        # 人物の色は人物部分どうしの色分布で合わせる。
        self.person = tone_curves(person[..., :3][inside], reference[inside])
        # 肌など特定の色のずれは、同じ位置の画素どうし（ぼかして位置ずれを吸収）で1次式を当てはめて直す。
        graded = apply_curves(person, self.person)[..., :3]
        soft = lambda image: np.stack([blur(image[..., c], 3) for c in range(3)], axis=2)
        self.mix = np.linalg.lstsq(features(soft(graded)[inside]), soft(reference)[inside], rcond=None)[0]
        # 壁は待機動画の壁そのものを、人物と影を除いた画素から滑らかな曲面として作り直す。
        scale = VIEW['width'] / size
        vy, vx = np.mgrid[0:size, 0:size]
        sx, sy = VIEW['x'] + (vx + 0.5) * scale, VIEW['y'] + (vy + 0.5) * scale
        use = blur(alpha, 6) < 0.01
        for _ in range(4):  # 影で暗い画素を外しながら当てはめ直す
            self.wall = np.linalg.lstsq(surface(sx[use], sy[use]), reference[use], rcond=None)[0]
            wall = surface(sx.ravel(), sy.ravel()) @ self.wall
            use &= (reference - wall.reshape(size, size, 3)).mean(axis=2) > -2
        wall = wall.reshape(size, size, 3)
        # 影：人物の形をずらしてぼかしたものが、壁をどれだけ暗くしているかを当てはめる。
        darkening = 1 - reference / np.maximum(wall, 1)
        outside = blur(alpha, 3) < 0.01
        darkening = darkening[outside]
        best = None
        for radius in (2, 4, 6, 8, 10, 14):
            for dy in range(0, 41, 4):
                for dx in range(-40, 81, 4):
                    shape = blur(shift_plain(alpha, dx, dy), radius)[outside]
                    denom = float((shape ** 2).sum())
                    if denom == 0:
                        continue
                    k = darkening.T @ shape / denom
                    err = float(((darkening - shape[:, None] * k) ** 2).sum())
                    if best is None or err < best[0]:
                        best = (err, dx, dy, radius, k)
        print('影の当てはめ誤差:', round(best[0], 2))
        _, dx, dy, radius, k = best
        self.shadow = {'dx': round(dx * scale), 'dy': round(dy * scale), 'radius': round(radius * scale),
                       'strength': np.clip(k, 0, 0.6)}

    def colors(self, rgba):
        out = apply_curves(rgba, self.person)
        h, w = out.shape[:2]
        out[..., :3] = np.clip(features(out[..., :3].reshape(-1, 3)) @ self.mix, 0, 255).reshape(h, w, 3)
        return out

    def person_rgba(self, rgba):
        """人物レイヤー（舞台座標）に色補正と影を加える。"""
        out = self.colors(rgba)
        alpha = out[..., 3] / 255
        sh = self.shadow
        shape = np.clip(blur(shift_plain(alpha, sh['dx'], sh['dy']), sh['radius']), 0, 1)
        # 壁を色ごとに (1 - strength) 倍暗くする影を、黒に近い色の半透明で表す。
        top = float(sh['strength'].max())
        if top <= 0:
            return out
        tint = WALL_LEVEL * (1 - sh['strength'] / top)
        shadow_alpha = shape * top * (1 - alpha)
        total = alpha + shadow_alpha
        safe = np.maximum(total, 1e-6)[..., None]
        out[..., :3] = (out[..., :3] * alpha[..., None] + tint * shadow_alpha[..., None]) / safe
        out[..., 3] = total * 255
        return out

    def background(self):
        ys, xs = np.mgrid[0:STAGE[1], 0:STAGE[0]]
        wall = surface(xs.ravel() + 0.5, ys.ravel() + 0.5) @ self.wall
        return np.clip(wall.reshape(STAGE[1], STAGE[0], 3), 0, 255)


def surface(x, y):
    """壁の明るさの2次曲面に使う項。舞台座標を0〜1に正規化する。"""
    u, v = x / STAGE[0], y / STAGE[1]
    return np.stack([np.ones_like(u), u, v, u * u, v * v, u * v], axis=1)


WALL_LEVEL = 240.0  # 影の色を求めるときの壁の明るさの目安


def shift_plain(values, dx, dy):
    """2次元配列を (dx, dy) だけ移動する。空いた部分は0。"""
    out = np.zeros_like(values)
    h, w = values.shape
    ys, yd = (slice(0, h - dy), slice(dy, h)) if dy >= 0 else (slice(-dy, h), slice(0, h + dy))
    xs, xd = (slice(0, w - dx), slice(dx, w)) if dx >= 0 else (slice(-dx, w), slice(0, w + dx))
    out[yd, xd] = values[ys, xs]
    return out


def stage_background(raw):
    background = Image.open(raw / 'bg.png').convert('RGB')
    scale = max(STAGE[0] / background.width, STAGE[1] / background.height)
    background = background.resize((round(background.width * scale), round(background.height * scale)), Image.LANCZOS)
    left, top = (background.width - STAGE[0]) // 2, (background.height - STAGE[1]) // 2
    return background.crop((left, top, left + STAGE[0], top + STAGE[1]))


def main(raw, dest):
    raw, dest = Path(raw), Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    neutral = rgb(raw / 'neutral.png')
    background = stage_background(raw)
    grade = None
    if (raw / 'reference.png').exists():
        reference = np.asarray(Image.open(raw / 'reference.png').convert('RGB'), dtype=np.float32)
        grade = Grade(reference, to_stage(key_green(neutral)), background)
        print('影:', {k: (v.round(3).tolist() if hasattr(v, 'round') else v)
                                                       for k, v in grade.shadow.items()})

    def save_person(rgba, path):
        stage = to_stage(rgba)
        if grade:
            stage = Image.fromarray(np.clip(grade.person_rgba(np.asarray(stage, dtype=np.float32)), 0, 255).astype(np.uint8), 'RGBA')
        stage.save(path, optimize=True)

    poses, report = {}, {}
    for name in ['neutral', *GESTURES]:
        source = raw / f'{name}.png'
        if not source.exists():
            print(f'skip: {source.name} がありません')
            continue
        pixels = neutral if name == 'neutral' else rgb(source)
        dx, dy = (0, 0) if name == 'neutral' else best_shift(neutral, pixels, FACE)
        save_person(shift(key_green(pixels), dx, dy), dest / f'{name}.png')
        entry = {'image': f'{name}.png'}
        report[name] = (dx, dy)
        closed = raw / f'{name}_eyes_closed.png'
        if closed.exists():
            eyes = rgb(closed)
            # 目を閉じた版は、目以外（鼻・口・顎）で位置を合わせる。
            ex, ey = best_shift(pixels, eyes, (FACE[0], 400, FACE[2], FACE[3]))
            save_person(shift(key_green(eyes), dx + ex, dy + ey), dest / f'{name}_eyes_closed.png')
            entry['eyes_closed'] = f'{name}_eyes_closed.png'
            report[name + '_eyes_closed'] = (dx + ex, dy + ey)
        poses[name] = entry

    half, opened = rgb(raw / 'mouth_half.png'), rgb(raw / 'mouth_open.png')
    aligned = []
    for image in (half, opened):
        mx, my = best_shift(neutral, image, (FACE[0], FACE[1], FACE[2], 400))
        aligned.append(shift(image, mx, my))
    x0, y0, x1, y1 = mouth_box(neutral, aligned)
    sx0, sy0 = PERSON_X + round(x0 * PERSON_SCALE), round(y0 * PERSON_SCALE)
    sx1, sy1 = PERSON_X + round(x1 * PERSON_SCALE), round(y1 * PERSON_SCALE)
    rect = {'x': sx0, 'y': sy0, 'width': sx1 - sx0, 'height': sy1 - sy0}
    for name, image in (('closed', neutral), ('half', aligned[0]), ('open', aligned[1])):
        crop = key_green(image, (x0, y0, x1, y1))
        # 編集で肌の色がわずかに変わるため、外周の平均色をneutralに合わせる。
        ring = np.ones((y1 - y0, x1 - x0), bool)
        ring[FEATHER:-FEATHER, FEATHER:-FEATHER] = False
        crop[..., :3] = np.clip(crop[..., :3] + (neutral[y0:y1, x0:x1][ring] - image[y0:y1, x0:x1][ring]).mean(axis=0), 0, 255)
        if grade:
            crop = grade.colors(crop)
        part = Image.fromarray(feathered(crop).astype(np.uint8), 'RGBA').resize((rect['width'], rect['height']), Image.LANCZOS)
        part.save(dest / f'mouth_{name}.png', optimize=True)
    for entry in poses.values():
        entry['mouth'] = dict(rect)

    if grade:
        background = Image.fromarray(np.round(grade.background()).astype(np.uint8), 'RGB')
    background.save(dest / 'background.png', optimize=True)

    manifest = {'name': dest.name, 'size': {'width': STAGE[0], 'height': STAGE[1]}, 'view': VIEW,
                'background': 'background.png', 'poses': poses,
                'mouths': {'closed': 'mouth_closed.png', 'half': 'mouth_half.png', 'open': 'mouth_open.png'}}
    (dest / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print('顔の位置補正（生成画像のピクセル）:', report)
    print('口の領域:', rect)


if __name__ == '__main__':
    main(*sys.argv[1:3])
