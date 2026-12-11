# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow>=11", "numpy>=2"]
# ///
"""しゃべり動画・身ぶり動画の各コマで、顔の位置・大きさ・傾きを求め、talk.json に書く。

    uv run --link-mode=copy --no-project tools/track_face.py avatar/rose \\
        --talk "待機A：髪に触れて微笑むロゼ.mp4" "待機B：考えながら襟元を整えるロゼ.mp4" \\
        --gesture wave="身ぶり_wave：手を振る.mp4"

- 基準は avatar/rose/background.png（待機動画の最後のコマ）。口の部品はこの絵の座標で作られている。
- 各コマについて「基準の座標 p → 動画の座標 c + t + s·R(r)·(p − c)」となる s（倍率）・r（角度）・t（ずれ）を、
  目・鼻・前髪のまわり（口は動くので除く）が最もよく重なるように探す。前のコマの値の近くから探す。
- 会話中は、再生中のコマの値で口の部品を変形して重ねる（動画生成は使わない）。
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
from PIL import Image

REGION = (150, 80, 330, 205)   # 目・鼻・前髪（480×480 の基準の座標）
CENTER = (240.0, 200.0)        # 回転と拡大の中心（鼻の下あたり）
STEP = 2                       # 比べる画素の間引き


def gray(image):
    return np.asarray(image.convert('L'), dtype=np.float32)


def frames(video, size):
    """動画の全コマ（グレー、size×size）。"""
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(video), '-vf', f'scale={size}:{size}',
                          '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, size, size).astype(np.float32)


def fps_of(video):
    rate = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate',
                           '-of', 'csv=p=0', str(video)], capture_output=True, text=True, check=True).stdout.strip()
    num, den = rate.split('/')
    return float(num) / float(den)


def sample(image, xs, ys):
    """双一次補間で image[ys, xs] を取る（範囲外は端の値）。xs, ys は (候補数, 点数)。"""
    h, w = image.shape
    xs = np.clip(xs, 0, w - 1.001)
    ys = np.clip(ys, 0, h - 1.001)
    x0, y0 = xs.astype(np.int32), ys.astype(np.int32)
    fx, fy = xs - x0, ys - y0
    a, b = image[y0, x0], image[y0, x0 + 1]
    c, d = image[y0 + 1, x0], image[y0 + 1, x0 + 1]
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy


def search(frame, points, values, cands, chunk=1000):
    """cands（[s, r度, tx, ty] の配列）のうち、最も誤差の小さいものと誤差。values は手本ごとの画素値の配列。"""
    if isinstance(values, list):
        return min((search(frame, points, v, cands, chunk) for v in values), key=lambda f: f[1])
    if len(cands) > chunk:
        found = [search(frame, points, values, cands[i:i + chunk]) for i in range(0, len(cands), chunk)]
        return min(found, key=lambda f: f[1])
    s, r, tx, ty = (cands[:, i:i + 1] for i in range(4))
    rad = np.radians(r)
    px, py = points[0][None] - CENTER[0], points[1][None] - CENTER[1]
    xs = CENTER[0] + tx + s * (np.cos(rad) * px - np.sin(rad) * py)
    ys = CENTER[1] + ty + s * (np.sin(rad) * px + np.cos(rad) * py)
    got = sample(frame, xs, ys)
    # 明るさの差（コマごとの圧縮や照明）を除いて比べる
    err = ((got - got.mean(1, keepdims=True)) - (values - values.mean())[None]) ** 2
    err = err.mean(1)
    i = int(err.argmin())
    return cands[i], float(err[i])


def grid(center, spans):
    axes = [np.arange(c - w, c + w + 1e-9, st) for c, (w, st) in zip(center, spans)]
    return np.stack(np.meshgrid(*axes, indexing='ij'), -1).reshape(-1, 4)


def track(video, bases):
    """bases は手本の絵（目を開けた顔・閉じた顔）。コマごとに合うほうで比べる。"""
    size = bases[0].shape[0]
    x0, y0, x1, y1 = REGION
    ys, xs = np.mgrid[y0:y1:STEP, x0:x1:STEP]
    points = (xs.ravel().astype(np.float32), ys.ravel().astype(np.float32))
    values = [base[ys, xs].ravel() for base in bases]
    out, prev = [], np.array([1.0, 0.0, 0.0, 0.0])
    for i, frame in enumerate(frames(video, size)):
        best = prev
        if i == 0:
            # 最初のコマだけ広く探す
            best, _ = search(frame, points, values, grid(best, [(0.06, 0.02), (8, 2), (24, 4), (24, 4)]))
        # 前のコマの近くを、ずれ → 倍率と角度 → 細かいずれ → 細かい倍率と角度 の順に絞り込む
        best, _ = search(frame, points, values, grid(best, [(0, 1), (0, 1), (8, 2), (8, 2)]))
        best, _ = search(frame, points, values, grid(best, [(0.02, 0.01), (2, 1), (0, 1), (0, 1)]))
        best, _ = search(frame, points, values, grid(best, [(0, 1), (0, 1), (1.5, 0.5), (1.5, 0.5)]))
        best, err = search(frame, points, values, grid(best, [(0.01, 0.005), (1, 0.5), (0, 1), (0, 1)]))
        prev = best
        out.append([round(float(v), 4) for v in best] + [round(err, 1)])
        if i % 60 == 0:
            print(f'  {video.name} {i}: s={best[0]:.3f} r={best[1]:.1f} t=({best[2]:.1f}, {best[3]:.1f}) err={err:.0f}')
    return out


def entry(video, base, dest):
    url = Path('../..') / video.name if video.parent.resolve() == dest.parent.parent.resolve() else video
    return {'video': url.as_posix(), 'fps': fps_of(video), 'track': track(video, base)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('dest', type=Path, help='素材フォルダー（avatar/rose）')
    parser.add_argument('--talk', nargs='*', default=[], type=Path, help='しゃべり動画（身ぶりなし）')
    parser.add_argument('--gesture', nargs='*', default=[], help='タグ=身ぶり動画[@最も身ぶりらしい秒]')
    parser.add_argument('--rate', type=float, default=1.3, help='再生速度（生成した動画の動きが遅いときに上げる）')
    args = parser.parse_args()
    background = Image.open(args.dest / 'background.png').convert('RGBA')
    base = [gray(background)]
    closed = json.loads((args.dest / 'manifest.json').read_text(encoding='utf-8'))['faces']['neutral']['eyes'].get('closed')
    if closed:
        base.append(gray(Image.alpha_composite(background, Image.open(args.dest / closed).convert('RGBA'))))
    talk = {'center': list(CENTER), 'rate': args.rate, 'clips': [], 'gestures': {}}
    for video in args.talk:
        talk['clips'].append(entry(video, base, args.dest))
    for item in args.gesture:
        tag, _, rest = item.partition('=')
        path, _, peak = rest.partition('@')
        talk['gestures'][tag] = {**entry(Path(path), base, args.dest), 'peak': float(peak or 1.0)}
    if not talk['clips']:
        sys.exit('しゃべり動画（--talk）を1本以上指定してください')
    (args.dest / 'talk.json').write_text(json.dumps(talk, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    manifest_path = args.dest / 'manifest.json'
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    manifest['talk'] = 'talk.json'
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print('talk.json:', len(talk['clips']), '本のしゃべり動画、身ぶり', list(talk['gestures']))


if __name__ == '__main__':
    main()
