# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "opencv-python-headless", "pillow"]
# ///
"""キーフレーム動画のコマごとに、あごと胸が手で隠れていない度合いを測り、`<動画名>.face.json` に保存する。

再生では、隠れていない所だけ、あご（口の開きに合わせる）と胸（呼吸）を少し動かす。手まで動かすと伸びて見えるため。
測り方: 口の位置（`<動画名>.track.json`）に合わせて、各コマの範囲を基準の正面の絵の同じ範囲と比べる。
手が入ると色が大きく変わる。ぼかしてから比べるので、ボタンや髪の小さなずれは数えない。
結果はコマごとの 0〜9 の文字列（9 = 隠れていない）。tools/build_avatar_videos.py が videos.json に入れる。
"""
import argparse
from contextlib import closing
import json
import sys
from pathlib import Path

import cv2
import numpy as np

# 範囲: (中心, 半径, 顔と一緒に回すか, ぼかし)。位置は口の枠の中心から、基準の絵の画素で。胸は体なので顔の傾きでは回さない。
REGIONS = {'chin': ((0, 20), (14, 6), True, 1.5), 'chest': ((0, 135), (40, 50), False, 3.0)}
# 違い（色の差の 90 パーセンタイル）が下の値以下なら隠れていない、上の値以上なら隠れている。
# あごは動画の中で話して動くあごでも違いが出る（そのときは重ねて動かさない）。胸は体の傾きで 40 近くまで違う。手が入ると 110 を超える。
THRESHOLDS = {'chin': (18.0, 40.0), 'chest': (40.0, 90.0)}
# 隠れるコマの前後 REACH 秒も動かさない（手が来る前に止め、離れてから戻す）。24fps なら 3 コマ。
REACH = 0.125


def points(radii, step=2):
    rx, ry = radii
    v, u = np.mgrid[-ry:ry + 1:step, -rx:rx + 1:step].astype(np.float32)
    keep = (u / rx) ** 2 + (v / ry) ** 2 <= 1
    return u[keep], v[keep]


def coords(pose, center, uv, turn):
    u, v = uv[0] + center[0], uv[1] + center[1]
    if turn:
        r = np.radians(pose.angle)
        c, s = np.cos(r) * pose.scale, np.sin(r) * pose.scale
        return pose.x + c * u - s * v, pose.y + s * u + c * v
    return pose.x + pose.scale * u, pose.y + pose.scale * v


def _sample(image, x, y):
    x, y = np.asarray(x, np.float32).reshape(1, -1), np.asarray(y, np.float32).reshape(1, -1)
    return cv2.remap(image, x, y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).reshape(-1, 3)


def differences(frames, poses, reference, reference_pose):
    """コマごと・範囲ごとの、基準の絵との違い。"""
    uvs = {name: points(radii) for name, (_, radii, _, _) in REGIONS.items()}
    reference = reference.astype(np.float32)
    ref = {name: _sample(cv2.GaussianBlur(reference, (0, 0), sigma), *coords(reference_pose, center, uvs[name], turn))
           for name, (center, _, turn, sigma) in REGIONS.items()}
    out = {name: [] for name in REGIONS}
    for pose, frame in zip(poses, frames):
        frame = frame.astype(np.float32)
        for name, (center, _, turn, sigma) in REGIONS.items():
            a = _sample(cv2.GaussianBlur(frame, (0, 0), sigma), *coords(pose, center, uvs[name], turn))
            out[name].append(float(np.percentile(np.abs(a - ref[name]).mean(axis=1), 90)))
    return out


def weights(diffs, low, high, fps=24):
    """違いを 0〜9 の文字列にする。隠れたコマの前後 REACH 秒も小さい方にそろえる。"""
    w = np.clip((high - np.asarray(diffs, float)) / (high - low), 0, 1)
    if not len(w):
        return ''
    reach = min(round(REACH * fps), len(w) - 1)
    padded = np.pad(w, reach, constant_values=np.inf)
    near = np.lib.stride_tricks.sliding_window_view(padded, 2 * reach + 1).min(axis=1)
    return ''.join(str(int(round(x * 9))) for x in near)


def measure(video, manifest):
    from tools import mouth_track as mt
    reference, center, _ = mt.reference_mouth(manifest)
    track = json.loads(Path(video).with_name(Path(video).stem + '.track.json').read_text(encoding='utf-8'))
    poses = [mt.Pose(*p) for p in track['frames']]
    with closing(mt.iter_video(video, reference.shape[1])) as frames:
        diffs = differences(frames, poses, reference, center)
        count = len(diffs['chin']) + sum(1 for _ in frames)
    if count != len(poses):
        raise ValueError(f'{Path(video).name}: {count} frames but {len(poses)} tracked poses')
    return {name: weights(d, *THRESHOLDS[name], track['fps']) for name, d in diffs.items()}


def main():
    parser = argparse.ArgumentParser(description='キーフレーム動画のコマごとに、あごと胸が隠れていない度合いを測る')
    parser.add_argument('folder', nargs='?', default='avatar/rose/videos')
    parser.add_argument('--manifest', default='avatar/rose/manifest.json')
    args = parser.parse_args()
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    for video in sorted(Path(args.folder).glob('*.mp4')):
        out = video.with_name(video.stem + '.face.json')
        if out.exists() and out.stat().st_mtime >= video.stat().st_mtime:
            continue
        out.write_text(json.dumps(measure(video, args.manifest), ensure_ascii=False), encoding='utf-8')
        print(f'{video.name}: {out.name}', flush=True)


if __name__ == '__main__':
    main()
