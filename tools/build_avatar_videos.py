# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow"]
# ///
"""キーフレーム動画のフォルダーから、再生に使う一覧 videos.json を作る。

フォルダーに置くもの:
- `開始→終了.mp4`（同じ組を複数置くときは `開始→終了_2.mp4` のように _ 以降を付ける）
- `clip_table.json`: {"home": 正面のキーフレーム名, "keyframes": {キーフレーム名: [タグ, ...]}, "mouths": {口の形: 絵}}

各動画の口の位置は tools/mouth_track.py で求め、`<動画名>.track.json` に保存して使い回す（動画より新しければ求め直さない）。
"""
import argparse
import json
import sys
from concurrent.futures import ProcessPoolExecutor
from functools import partial
from pathlib import Path

ARROW = '→'


def parse_name(name):
    stem = Path(name).stem
    if ARROW not in stem:
        raise ValueError(f'「開始{ARROW}終了」の名前ではありません: {name}')
    start, end = stem.split(ARROW, 1)
    return start, end.split('_', 1)[0]


def _cache(video):
    return video.with_name(video.stem + '.track.json')


def _fresh(video):
    cache = _cache(video)
    return cache.exists() and cache.stat().st_mtime >= video.stat().st_mtime


def untracked(folder):
    return [v for v in sorted(Path(folder).glob('*.mp4')) if not _fresh(v)]


def track_of(video, analyze):
    cache = _cache(video)
    if _fresh(video):
        return json.loads(cache.read_text(encoding='utf-8'))
    track = analyze(video)
    cache.write_text(json.dumps(track, ensure_ascii=False), encoding='utf-8')
    return track


def build(folder, analyze):
    folder = Path(folder)
    table = json.loads((folder / 'clip_table.json').read_text(encoding='utf-8'))
    known = table['keyframes']
    clips, warnings = [], []
    for video in sorted(folder.glob('*.mp4')):
        start, end = parse_name(video.name)
        for name in (start, end):
            if name not in known:
                warnings.append(f'{video.name}: キーフレーム「{name}」が clip_table.json にありません')
        track = track_of(video, analyze)
        clips.append({'file': video.name, 'from': start, 'to': end, 'duration': round(len(track['frames']) / track['fps'], 4),
                      'fps': track['fps'], 'frames': track['frames']})
    return {'home': table['home'], 'keyframes': known, 'mouths': table.get('mouths', {}), 'clips': clips}, warnings


def _track(manifest, video):
    from tools import mouth_track
    print(f'口の位置を追跡中: {video.name}', flush=True)
    result, _ = mouth_track.analyze(video, manifest)
    return track_of(video, lambda v: {'fps': result['fps'], 'frames': result['frames']})


def main():
    parser = argparse.ArgumentParser(description='キーフレーム動画の一覧 videos.json を作る')
    parser.add_argument('folder', nargs='?', default='avatar/rose/videos')
    parser.add_argument('--manifest', default='avatar/rose/manifest.json')
    parser.add_argument('--jobs', type=int, default=4, help='同時に追跡する動画の数')
    args = parser.parse_args()
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    # 追跡は 1 本ずつ時間がかかるので、まだの動画を並べて追跡し、結果（.track.json）を build で使う。
    with ProcessPoolExecutor(args.jobs) as pool:
        list(pool.map(partial(_track, args.manifest), untracked(args.folder)))
    result, warnings = build(args.folder, partial(_track, args.manifest))
    out = Path(args.folder) / 'videos.json'
    out.write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
    for warning in warnings:
        print('注意:', warning)
    print(f"{len(result['clips'])} 本 → {out}")


if __name__ == '__main__':
    main()
