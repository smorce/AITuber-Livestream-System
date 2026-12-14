# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "opencv-python-headless"]
# ///
"""キーフレーム動画の始めと終わりの止まっているコマを測り、clip_table.json の timing（使う範囲）に書く。

しゃべり待ち動画（同じキーフレームに戻る動画）は始めと終わりを、身ぶりの間を動く動画は終わりだけを切る
（動き出しは待機動画からそのまま続くので切らない）。
測り方: 120×120 の白黒に縮め、最初（最後）のコマとの平均の差が MOVE を超えた最初（最後）のコマを動きの始め（終わり）とし、
その前を KEEP_BEFORE コマ、後を KEEP_AFTER（動く動画は KEEP_ARRIVAL）コマ残す。
書いたら tools/build_avatar_videos.py で videos.json を作り直す。
"""
import argparse
import json
import subprocess
from pathlib import Path

import cv2
import numpy as np

if __package__:
    from .even_motion import raw_frames
else:
    from even_motion import raw_frames

SIZE, MOVE = 120, 1.2
KEEP_BEFORE, KEEP_AFTER, KEEP_ARRIVAL = 2, 4, 2


def read_gray(path):
    command = ['ffmpeg', '-v', 'error', '-i', str(path), '-f', 'rawvideo', '-pix_fmt', 'gray', '-']
    probe = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
                            '-of', 'csv=p=0', str(path)], capture_output=True, text=True, check=True).stdout
    w, h = map(int, probe.strip().split(','))
    return [
        cv2.resize(np.frombuffer(frame, np.uint8).reshape(h, w), (SIZE, SIZE),
                   interpolation=cv2.INTER_AREA).astype(np.float32)
        for frame in raw_frames(command, w * h)
    ]


def active(frames):
    """動いている最初と最後のコマ。動きがなければ None。"""
    first = next((i for i, f in enumerate(frames) if np.abs(f - frames[0]).mean() > MOVE), None)
    if first is None:
        return None
    last = next((i for i in range(len(frames) - 1, first - 1, -1)
                 if np.abs(frames[i] - frames[-1]).mean() > MOVE), None)
    # 最後のコマとの差がどこも小さい・動きの始めが終わりより後なら、切る所はない。
    return (first, last) if last is not None else None


def loop_timing(frames):
    span = active(frames)
    if span is None:
        return {}
    first, last = max(0, span[0] - KEEP_BEFORE), min(len(frames) - 1, span[1] + KEEP_AFTER)
    timing = {}
    if first > 0:
        timing['in'] = first
    if last < len(frames) - 1:
        timing['out'] = last
    return timing


def transition_timing(frames):
    span = active(frames)
    if span is None:
        return {}
    last = min(len(frames) - 1, span[1] + KEEP_ARRIVAL)
    return {'out': last} if last < len(frames) - 1 else {}


def main():
    parser = argparse.ArgumentParser(description='キーフレーム動画の止まっている始めと終わりを測り、clip_table.json の timing に書く')
    parser.add_argument('folder', nargs='?', default='avatar/rose/videos')
    args = parser.parse_args()
    folder = Path(args.folder)
    table_path = folder / 'clip_table.json'
    table = json.loads(table_path.read_text(encoding='utf-8'))
    timing = {}
    for video in sorted(folder.glob('*.mp4')):
        start, end = video.stem.split('→', 1)
        frames = read_gray(video)
        measured = loop_timing(frames) if start == end.split('_', 1)[0] else transition_timing(frames)
        if measured:
            timing[video.name] = measured
        print(f'{video.name}: {measured}', flush=True)
    table['timing'] = timing
    table_path.write_text(json.dumps(table, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print(f'{len(timing)} 本 → {table_path}')


if __name__ == '__main__':
    main()
