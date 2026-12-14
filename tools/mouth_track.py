# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow"]
# ///
"""動画の各コマで口の位置・角度・大きさを求め、口の絵で上書きする。

座標はすべて「基準の正面の絵」（avatar/rose/background.png）を基準にする。
口の絵は基準の絵の口の枠に合わせて描かれている前提で、Pose はその絵を
どこに（x, y：口の枠の中心）、何度回して（angle）、何倍で（scale）置くかを表す。

1. 検出: 基準の絵の顔まわり（目・鼻・あご。口は除く）をキーフレームに重ね、口の Pose を求める。
2. 追跡: 各コマに、最初と最後のキーフレームの顔まわりを重ね、よく合う方の結果を使う。
   両端のコマはキーフレームそのものなので、ずれがたまらない。
3. 上書き: 口の絵を Pose に合わせて描く。
"""
import argparse
import json
import math
import subprocess
from collections import namedtuple
from pathlib import Path

import numpy as np
from PIL import Image

if __package__:
    from .even_motion import raw_frames
else:
    from even_motion import raw_frames

Pose = namedtuple('Pose', 'x y angle scale')
# 顔まわりの範囲（口の枠の幅・高さを単位、口の枠の中心から）。目・鼻・あごの線が入り、髪の房は入りにくい。
FACE = (-0.85, 0.85, -1.2, 0.4)
# 重ね合わせに使わない口の範囲。口が開いても入らないよう下に広め。
MOUTH = (-0.4, 0.4, -0.2, 0.35)
BLURS = (4.0, 2.0, 1.0)


def gray(rgb):
    rgb = np.asarray(rgb, np.float32)
    return rgb[..., :3] @ np.array([0.299, 0.587, 0.114], np.float32) if rgb.ndim == 3 else rgb


def blur(image, sigma):
    radius = max(1, int(3 * sigma))
    kernel = np.exp(-0.5 * (np.arange(-radius, radius + 1) / sigma) ** 2)
    kernel /= kernel.sum()
    padded = np.pad(image, radius, mode='edge')
    rows = sum(k * padded[:, i:i + image.shape[1]] for i, k in enumerate(kernel))
    return sum(k * rows[i:i + image.shape[0]] for i, k in enumerate(kernel)).astype(np.float32)


def sample(image, x, y):
    """双一次補間。範囲外は端の値。"""
    h, w = image.shape[:2]
    x = np.clip(x, 0, w - 1.001)
    y = np.clip(y, 0, h - 1.001)
    x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int)
    fx, fy = x - x0, y - y0
    if image.ndim == 3:
        fx, fy = fx[..., None], fy[..., None]
    top = image[y0, x0] * (1 - fx) + image[y0, x0 + 1] * fx
    bottom = image[y0 + 1, x0] * (1 - fx) + image[y0 + 1, x0 + 1] * fx
    return (top * (1 - fy) + bottom * fy).astype(np.float32)


def matrix(pose):
    c = math.cos(math.radians(pose.angle)) * pose.scale
    s = math.sin(math.radians(pose.angle)) * pose.scale
    return np.array([[c, -s, pose.x], [s, c, pose.y], [0, 0, 1]])


def pose_of(m):
    return Pose(float(m[0, 2]), float(m[1, 2]), math.degrees(math.atan2(m[1, 0], m[0, 0])), float(math.hypot(m[0, 0], m[1, 0])))


def region(size, step=1):
    """顔まわりの点（口の枠の中心からの位置、基準の絵の画素単位）。"""
    w, h = size
    x0, x1, y0, y1 = FACE
    u, v = np.meshgrid(np.arange(x0 * w, x1 * w + 1e-6, step), np.arange(y0 * h, y1 * h + 1e-6, step))
    a0, a1, b0, b1 = MOUTH
    keep = ~((u >= a0 * w) & (u <= a1 * w) & (v >= b0 * h) & (v <= b1 * h))
    return u[keep].astype(np.float32), v[keep].astype(np.float32)


def warp_points(m, u, v):
    return m[0, 0] * u + m[0, 1] * v + m[0, 2], m[1, 0] * u + m[1, 1] * v + m[1, 2]


def reference_samples(template, key, u, v):
    km = matrix(key)
    T = sample(template, *warp_points(km, u, v))
    gx = (sample(template, *warp_points(km, u + 1, v)) - sample(template, *warp_points(km, u - 1, v))) / 2
    gy = (sample(template, *warp_points(km, u, v + 1)) - sample(template, *warp_points(km, u, v - 1))) / 2
    sd = np.stack([gx * u + gy * v, -gx * v + gy * u, gx, gy], 1).astype(np.float64)
    return T, sd, T.mean(), T.std() + 1e-6


def lucas_kanade(template, key, image, m, u, v, iterations=30, *, samples=None):
    """template を key で置いた顔まわりが image の m の位置に重なるよう m を直す（逆合成法、外れ値に強い重み）。"""
    T, sd, t_mean, t_std = reference_samples(template, key, u, v) if samples is None else samples
    error = 1.0
    for _ in range(iterations):
        x, y = warp_points(m, u, v)
        inside = (x >= 0) & (y >= 0) & (x <= image.shape[1] - 1) & (y <= image.shape[0] - 1)
        warped = sample(image, x, y)
        # 明るさの違いはそろえてから比べる。
        warped = (warped - warped[inside].mean()) / (warped[inside].std() + 1e-6) * t_std + t_mean
        e = (warped - T).astype(np.float64)
        sigma = 1.4826 * np.median(np.abs(e[inside])) + 1e-6
        weight = np.where(inside, np.minimum(1.0, 1.345 * sigma / (np.abs(e) + 1e-12)), 0.0)
        hessian = sd.T @ (sd * weight[:, None])
        a, b, tx, ty = np.linalg.solve(hessian, sd.T @ (weight * e))
        m = m @ np.linalg.inv(np.array([[1 + a, -b, tx], [b, 1 + a, ty], [0, 0, 1]]))
        error = float(np.sqrt((weight * e * e).sum() / weight.sum()) / t_std)
        if max(abs(a), abs(b)) < 1e-5 and max(abs(tx), abs(ty)) < 1e-3:
            break
    return m, error


def align(template, key, image, start, size, blurred=None, *, levels=None):
    """template 上で key に置いた口の顔まわりを image に重ね、image 上の口の Pose と合わなさを返す。

    blurred を渡すと、ぼかした画像を使い回す（{sigma: (template, image)}）。
    """
    m = matrix(start)
    error = 1.0
    for sigma in BLURS:
        t, i = blurred[sigma] if blurred else (blur(template, sigma), blur(image, sigma))
        if levels is None:
            u, v = region(size, step=max(1, int(sigma / 2)))
            samples = None
        else:
            u, v, samples = levels[sigma]
        m, error = lucas_kanade(t, key, i, m, u, v, samples=samples)
    return pose_of(m), error


def detect(reference, mouth, keyframe, size, reach=40, angles=(-12, -6, 0, 6, 12)):
    """基準の絵の口（mouth）がキーフレームのどこにあるかを求める。"""
    t, k = blur(reference, 4.0), blur(keyframe, 4.0)
    u, v = region(size, step=2)
    T = sample(t, *warp_points(matrix(mouth), u, v))
    T = (T - T.mean()) / (T.std() + 1e-6)
    best = (np.inf, mouth)
    # まず平行移動と回転を粗く探し、そこから細かく合わせる。
    offsets = np.arange(-reach, reach + 1, 2)
    dy, dx = (grid.ravel() for grid in np.meshgrid(offsets, offsets, indexing='ij'))
    batch_size = 16
    for angle in angles:
        guess = Pose(mouth.x, mouth.y, mouth.angle + angle, mouth.scale)
        m = matrix(guess)
        x, y = m[0, 0] * u + m[0, 1] * v, m[1, 0] * u + m[1, 1] * v
        for i in range(0, len(dx), batch_size):
            batch = slice(i, i + batch_size)
            xs = x + (mouth.x + dx[batch]).astype(x.dtype)[:, None]
            ys = y + (mouth.y + dy[batch]).astype(y.dtype)[:, None]
            values = sample(k, xs, ys)
            values = (values - values.mean(axis=1, keepdims=True)) / (values.std(axis=1, keepdims=True) + 1e-6)
            costs = np.mean((values - T) ** 2, axis=1)
            costs[np.isnan(costs)] = np.inf
            j = int(costs.argmin())
            if costs[j] < best[0]:
                best = (float(costs[j]), guess._replace(x=mouth.x + int(dx[i + j]), y=mouth.y + int(dy[i + j])))
    pose, _ = align(reference, mouth, keyframe, best[1], size)
    return pose


def track(frames, first, last, size):
    """各コマの口の Pose。first・last は最初と最後のコマ（キーフレーム）の口。"""
    frames = list(frames)
    cache = {}

    def blurred(index):
        if index not in cache:
            image = gray(frames[index])
            cache[index] = {s: blur(image, s) for s in BLURS}
        return cache[index]

    def run(order, key_index, key):
        results, pose = {}, key
        if not order:
            return results
        template = blurred(key_index)
        levels = {}
        for sigma in BLURS:
            u, v = region(size, step=max(1, int(sigma / 2)))
            levels[sigma] = u, v, reference_samples(template[sigma], key, u, v)
        for index in order:
            image = blurred(index)
            pair = {s: (template[s], image[s]) for s in BLURS}
            pose, error = align(frames[key_index], key, frames[index], pose, size, blurred=pair, levels=levels)
            results[index] = (pose, error)
        return results

    n = len(frames)
    forward = run(range(1, n - 1), 0, first)
    backward = run(range(n - 2, 0, -1), n - 1, last)
    middle = [min(forward[i], backward[i], key=lambda r: r[1])[0] for i in range(1, n - 1)]
    return [first, *middle, last] if n > 1 else [first]


def overlay(frame, sprite, pose):
    """口の絵（RGBA、中心が口の枠の中心）を pose に合わせて frame に重ねる。"""
    frame = np.asarray(frame, np.float32)
    sprite = np.asarray(sprite, np.float32)
    h, w = sprite.shape[:2]
    reach = math.hypot(w, h) / 2 * pose.scale + 2
    x0, x1 = max(0, int(pose.x - reach)), min(frame.shape[1], int(pose.x + reach) + 2)
    y0, y1 = max(0, int(pose.y - reach)), min(frame.shape[0], int(pose.y + reach) + 2)
    ys, xs = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    inverse = np.linalg.inv(matrix(pose))
    u, v = warp_points(inverse, xs, ys)
    u, v = u + (w - 1) / 2, v + (h - 1) / 2
    padded = np.pad(sprite, ((1, 1), (1, 1), (0, 0)))
    premultiplied = padded.copy()
    premultiplied[..., :3] *= padded[..., 3:] / 255
    patch = sample(premultiplied, u + 1, v + 1)
    alpha = patch[..., 3:] / 255
    out = frame.copy()
    out[y0:y1, x0:x1] = patch[..., :3] + out[y0:y1, x0:x1] * (1 - alpha)
    return out


# 切り抜く口の形（口の枠に対する半径と中心）。内側は不透明、外側へなめらかに透明。あごの線は入れない。
CUT = {'inner': (0.3, 0.2), 'outer': (0.42, 0.3), 'center': (0.0, -0.03)}


def cut(frame, pose, size):
    """frame の pose の位置の口を、まっすぐ・基準の大きさの RGBA で切り抜く（overlay の逆）。"""
    w, h = size
    v, u = np.mgrid[0:h, 0:w].astype(np.float32)
    u, v = u - (w - 1) / 2, v - (h - 1) / 2
    rgb = sample(np.asarray(frame, np.float32), *warp_points(matrix(pose), u, v))
    cx, cy = CUT['center'][0] * w, CUT['center'][1] * h
    inner = np.hypot((u - cx) / (CUT['inner'][0] * w), (v - cy) / (CUT['inner'][1] * h))
    outer = np.hypot((u - cx) / (CUT['outer'][0] * w), (v - cy) / (CUT['outer'][1] * h))
    # 同じ向きでは inner と outer は距離に比例するので、outer=1 の点で inner は edge になる。
    # inner=1 で不透明、inner=edge で透明になるよう混ぜる。
    edge = np.where(outer > 1e-6, inner / np.maximum(outer, 1e-6), 2.0)
    alpha = np.clip((edge - inner) / np.maximum(edge - 1, 1e-6), 0, 1)
    alpha = alpha * alpha * (3 - 2 * alpha)
    return np.dstack([rgb, alpha * 255]).astype(np.float32)


# ---- 動画の読み書きと実行 ----

def iter_video(path, size):
    command = ['ffmpeg', '-v', 'error', '-i', str(path), '-vf', f'scale={size}:{size}:flags=lanczos',
               '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
    for data in raw_frames(command, size * size * 3):
        yield np.frombuffer(data, np.uint8).reshape(size, size, 3)


def read_video(path, size):
    return list(iter_video(path, size))


def video_fps(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate',
                          '-of', 'csv=p=0', str(path)], capture_output=True, text=True, check=True).stdout.strip()
    num, den = out.split('/')
    return float(num) / float(den)


def reference_mouth(manifest_path, face='neutral'):
    manifest = json.loads(Path(manifest_path).read_text(encoding='utf-8'))
    box = manifest['faces'][face]['mouth']
    image = Path(manifest_path).parent / manifest['background']
    center = Pose(box['x'] + (box['width'] - 1) / 2, box['y'] + (box['height'] - 1) / 2, 0.0, 1.0)
    return np.asarray(Image.open(image).convert('RGB')), center, (box['width'], box['height'])


def analyze(video, manifest, face='neutral'):
    reference, mouth, size = reference_mouth(manifest, face)
    frames = read_video(video, reference.shape[1])
    ref_gray = gray(reference)
    first = detect(ref_gray, mouth, gray(frames[0]), size)
    last = detect(ref_gray, mouth, gray(frames[-1]), size)
    poses = track(frames, first, last, size)
    return {'video': Path(video).name, 'fps': video_fps(video), 'size': reference.shape[1],
            'mouth': {'width': size[0], 'height': size[1]},
            'frames': [[round(p.x, 2), round(p.y, 2), round(p.angle, 2), round(p.scale, 4)] for p in poses]}, frames


def sheet(frames, poses, size, every=4, half=60, zoom=2):
    """確認用の一覧。各コマの顔を拡大し、口の枠（青）と基準の口の線の位置（緑）を描く。"""
    from PIL import ImageDraw
    w, h = size
    tile = 2 * half * zoom
    picks = list(range(0, len(frames), every))
    if picks[-1] != len(frames) - 1:
        picks.append(len(frames) - 1)
    cols = 8
    out = Image.new('RGB', (cols * tile, -(-len(picks) // cols) * tile), 'white')
    for k, i in enumerate(picks):
        p = poses[i]
        left, top = int(p.x) - half, int(p.y) - half
        im = Image.fromarray(np.asarray(frames[i], np.uint8)).crop((left, top, left + 2 * half, top + 2 * half))
        im = im.resize((tile, tile), Image.LANCZOS)
        draw = ImageDraw.Draw(im)
        m = matrix(p)
        to = lambda x, y: ((x - left + 0.5) * zoom, (y - top + 0.5) * zoom)
        corners = [warp_points(m, u, v) for u, v in [(-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2), (-w / 2, h / 2)]]
        draw.polygon([to(*c) for c in corners], outline=(0, 120, 255))
        line = [to(*warp_points(m, u, -0.07 * h)) for u in (-0.15 * w, 0.15 * w)]
        draw.line(line, fill=(0, 200, 0), width=2)
        draw.text((4, 4), str(i), fill=(0, 0, 0))
        out.paste(im, ((k % cols) * tile, (k // cols) * tile))
    return out


def main():
    parser = argparse.ArgumentParser(description='動画の各コマの口の位置を求めて JSON に書く')
    parser.add_argument('video')
    parser.add_argument('--manifest', default='avatar/rose/manifest.json')
    parser.add_argument('--out', required=True)
    parser.add_argument('--sheet', help='確認用の一覧画像の書き出し先')
    args = parser.parse_args()
    result, frames = analyze(args.video, args.manifest)
    Path(args.out).write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
    print(f"{len(result['frames'])} コマ → {args.out}")
    if args.sheet:
        size = (result['mouth']['width'], result['mouth']['height'])
        sheet(frames, [Pose(*f) for f in result['frames']], size).save(args.sheet)
        print(f'一覧 → {args.sheet}')


if __name__ == '__main__':
    main()
