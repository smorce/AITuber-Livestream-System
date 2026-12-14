# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy"]
# ///
"""補間した身ぶりの間の動画で、数コマおきに止まる動きを、コマの並べ直しでならす。

元の 24fps 動画は 2〜3 コマおきにほぼ同じコマが入っていて、4 倍に補間しても「動いて止まる」が残る。
コマごとの動きの量を測り、動きの速さを SMOOTH 秒の幅でならした速さに合わせて、出すコマを選び直す。
止まっているコマは飛ばし、動いているコマの間の位置は隣り合う 2 コマを混ぜて作る
（同じコマを続けて出すと 60Hz の画面で止まって見える）。ただし隣のコマの違いが大きい所は混ぜず、近いほうのコマを出す。
最初と最後のコマ、コマ数（長さ）、動きの前後の止まっている所は変えない。色は変えず、コマを並べ直すだけ。
止まりの少ない動画もそのまま写すので、入れる前に同じ間隔でキーフレームを入れておく（-g は fps÷4）。
使い方: python tools/even_motion.py <出力先フォルダ> <動画>...（止まりの割合 MIN_STALLS 未満の動画はそのまま写す）
"""
import argparse
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np

SMOOTH = 0.1  # 秒。止まる間隔（24fps の 2〜3 コマ）より広く、身ぶり全体の加減速より狭く
STILL = 0.3  # 160×160 の白黒で、コマの差の平均がこれ以下なら止まっている
MIN_STALLS = 0.05
SIZE = 160
BLEND_MAX = 1.5  # 前後のコマの違いがこれより大きいと、混ぜると手が二重に見える（補間でも動きの大きい所は少しぼやける）
BLEND_MIN = 0.05
# 秒。再生中の位置合わせ（シーク）は直前のキーフレームから解き直すので、間隔が長いと止まる（x264 の既定は 250 コマ）
KEY_INTERVAL = 0.25  # コマの間の位置がこれより整数に近ければ、混ぜずにそのコマを出す


def steady(diffs):
    """前後のコマとの中央値。キーフレームのコマだけ画質が変わって出る、1 コマだけの差を動きと数えない。"""
    d = np.asarray(diffs, float)
    if len(d) < 3:
        return d
    padded = np.pad(d, 1, mode='reflect')
    return np.median(np.stack([padded[:-2], padded[1:-1], padded[2:]]), axis=0)


def schedule(diffs, fps=96, smooth=SMOOTH):
    """出すコマの位置（コマ番号。間の位置は小数）の並び。diffs[i] はコマ i と i+1 の動きの量。"""
    d = steady(diffs)
    order = np.arange(len(d) + 1, dtype=float)
    moving = np.flatnonzero(d > STILL)
    if len(moving) < 2:
        return order
    first, last = moving[0], moving[-1] + 1
    part = d[first:last]
    sigma = smooth * fps
    reach = int(3 * sigma)
    kernel = np.exp(-0.5 * (np.arange(-reach, reach + 1) / sigma) ** 2)
    speed = np.convolve(np.pad(part, reach, mode='reflect'), kernel / kernel.sum(), 'valid')
    target = np.concatenate([[0.0], np.cumsum(speed)])
    actual = np.concatenate([[0.0], np.cumsum(part + 1e-9)])
    target *= actual[-1] / target[-1]
    order[first:last + 1] = first + np.interp(target, actual, np.arange(len(actual)))
    return np.where(np.abs(order - np.rint(order)) < BLEND_MIN, np.rint(order), order)


def stalls(diffs, fps=96):
    """動き始めから動き終わりまでのうち、ならした速さに比べて、ほぼ止まっているコマの割合。"""
    d = steady(diffs)
    moving = np.flatnonzero(d > STILL)
    if len(moving) < 2:
        return 0.0
    width = round(0.25 * fps) | 1
    smooth = np.convolve(d, np.ones(width) / width, 'same')
    part = slice(moving[0], moving[-1] + 1)
    return float((d[part] < 0.3 * smooth[part]).mean())


def probe(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate',
                          '-of', 'csv=p=0', str(path)], capture_output=True, text=True, check=True).stdout.strip().split(',')
    num, den = map(int, out[2].split('/'))
    return int(out[0]), int(out[1]), num / den


def read(path, width, height):
    """コマを YUV のまま読む（色の変換をしないため）。"""
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(path), '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'],
                         capture_output=True, check=True).stdout
    size = width * height * 3 // 2
    return [raw[i:i + size] for i in range(0, len(raw), size)]


def differences(frames, width, height):
    gray = [np.frombuffer(f[:width * height], np.uint8).reshape(height, width) for f in frames]
    step = width // SIZE
    small = [g[:step * SIZE, :step * SIZE].reshape(SIZE, step, SIZE, step).mean(axis=(1, 3)) for g in gray]
    return [float(np.abs(b - a).mean()) for a, b in zip(small, small[1:])]


def at(frames, x, diffs=None):
    """位置 x のコマ。間の位置なら前後のコマを YUV のまま混ぜる。前後の違いが BLEND_MAX を超えるなら近いほうのコマ。"""
    i = int(np.floor(x))
    w = x - i
    if w == 0:
        return frames[i]
    if diffs is not None and diffs[i] > BLEND_MAX:
        return frames[i + round(w)]
    a, b = (np.frombuffer(frames[k], np.uint8).astype(np.float32) for k in (i, i + 1))
    return np.rint(a + (b - a) * w).astype(np.uint8).tobytes()


def encode_command(path, width, height, fps):
    """YUV のコマを受け取って書く ffmpeg の命令。KEY_INTERVAL 秒ごとにキーフレームを入れる。"""
    return ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', f'{width}x{height}', '-r', f'{fps:g}',
            '-i', '-', '-c:v', 'libx264', '-crf', '16', '-g', str(round(fps * KEY_INTERVAL)), '-pix_fmt', 'yuv420p', str(path)]


def write(path, frames, width, height, fps):
    subprocess.run(encode_command(path, width, height, fps), input=b''.join(frames), check=True)


def even(video, out_dir):
    width, height, fps = probe(video)
    frames = read(video, width, height)
    diffs = differences(frames, width, height)
    share = stalls(diffs, fps)
    target = Path(out_dir) / Path(video).name
    if share < MIN_STALLS:
        shutil.copy2(video, target)
        return share, False
    write(target, [at(frames, x, diffs) for x in schedule(diffs, fps)], width, height, fps)
    return share, True


def main():
    parser = argparse.ArgumentParser(description='補間した動画の、数コマおきに止まる動きをならす')
    parser.add_argument('out_dir')
    parser.add_argument('videos', nargs='+')
    args = parser.parse_args()
    Path(args.out_dir).mkdir(parents=True, exist_ok=True)
    for video in args.videos:
        share, changed = even(video, args.out_dir)
        print(f'{Path(video).name}\t止まり {share:.2f}\t{"ならした" if changed else "そのまま"}', file=sys.stdout)


if __name__ == '__main__':
    main()
