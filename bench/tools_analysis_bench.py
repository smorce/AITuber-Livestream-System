"""実素材を一時フォルダーで処理し、工程ごとの時間と最大 RSS を測る。"""
import hashlib
import json
import os
from pathlib import Path
import resource
import shutil
import subprocess
import sys
import tempfile
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
VIDEOS = ROOT / 'avatar/rose/videos'
MANIFEST = VIDEOS.parent / 'manifest.json'
SAMPLES = ('困り顔→胸に手.mp4', '強調→考える.mp4', '驚き→説明.mp4')
TOOLS = ('mouth_track', 'face_regions', 'clip_timing', 'transition_qa', 'even_motion',
         'transition_report', 'qa_golden', 'gamebar_report', 'build_avatar_videos')


def ffmpeg(*args):
    subprocess.run(['ffmpeg', '-v', 'error', '-y', *map(str, args)], check=True)


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def prepare(folder, quick):
    import numpy as np
    from PIL import Image

    clips = [VIDEOS / name for name in (SAMPLES[:1] if quick else SAMPLES)]
    for name in ('tracking', 'analysis', 'captures', 'frames'):
        (folder / name).mkdir()
    for clip in clips:
        if quick:
            # 口の追跡と未キャッシュのビルドには、同じ実素材の連続した先頭 8 コマを使う。
            ffmpeg('-i', clip, '-an', '-frames:v', 8, '-c:v', 'libx264', '-qp', 0,
                   '-threads', 2, folder / 'tracking' / clip.name)
        else:
            (folder / 'tracking' / clip.name).symlink_to(clip)
        (folder / 'analysis' / clip.name).symlink_to(clip)
        track = clip.with_suffix('.track.json')
        shutil.copy2(track, folder / 'analysis' / track.name)
    table = read_json(VIDEOS / 'clip_table.json')
    table['timing'] = {} if quick else {c.name: table.get('timing', {}).get(c.name, {}) for c in clips}
    (folder / 'tracking/clip_table.json').write_text(json.dumps(table), encoding='utf-8')
    for i, clip in enumerate(clips):
        raw = subprocess.check_output([
            'ffmpeg', '-v', 'error', '-i', str(clip), '-vf', 'fps=2,scale=96:96',
            '-frames:v', '3', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
        ])
        for j, frame in enumerate(np.frombuffer(raw, np.uint8).reshape(-1, 96, 96, 3)):
            name = folder / 'frames' / f'{i}-{j}'
            Image.fromarray(frame).save(name.with_suffix('.png'))
            mask = np.zeros((96, 96), dtype=np.float32)
            mask[40:80, 24:80] = 1
            np.save(f'{name}_mask.npy', mask)
        stamp = f'2026-12-15 00-00-{i:02}'
        capture = folder / 'captures' / f'ブラウン管TV 配信プラットフォーム - Google Chrome {stamp}.mp4'
        ffmpeg('-i', clip, '-c', 'copy', '-metadata', 'artist=Microsoft Game DVR',
               '-metadata', f'creation_time=2026-12-15T00:00:{i + 4:02}Z', capture)


def qa_input(folder):
    import numpy as np
    from PIL import Image

    paths = sorted((folder / 'frames').glob('*.png'))
    frames = [np.asarray(Image.open(path)) for path in paths]
    masks = [np.load(f'{path.with_suffix("")}_mask.npy') for path in paths]
    return paths, frames, masks


def run_case(name, folder, jobs):
    from contextlib import redirect_stdout
    from importlib import import_module

    module = import_module(f'tools.{name}')
    clips = sorted((folder / 'analysis').glob('*.mp4'))
    tracking = sorted((folder / 'tracking').glob('*.mp4'))
    start = perf_counter()
    with redirect_stdout(sys.stderr):
        if name == 'mouth_track':
            result = [module.analyze(clip, MANIFEST)[0] for clip in tracking]
        elif name == 'face_regions':
            result = [module.measure(clip, MANIFEST) for clip in clips]
        elif name == 'clip_timing':
            result = []
            for clip in clips:
                frames = module.read_gray(clip)
                result.append([module.loop_timing(frames), module.transition_timing(frames)])
        elif name == 'even_motion':
            target = folder / name
            target.mkdir()
            result = [module.even(clip, target) for clip in clips]
        elif name == 'transition_qa':
            _, frames, masks = qa_input(folder)
            result = [module.seam_issues(frames[0], frame, mask) for frame, mask in zip(frames, masks)]
            result.append(module.pose_gap(frames[0], frames[-1], masks[-1]))
        elif name == 'transition_report':
            paths, frames, masks = qa_input(folder)
            result = module.check_sequence(frames[0], frames[-1], frames, masks)
            module.write_report(result, frames, frames[0], folder / 'report', [p.stem for p in paths])
        elif name == 'qa_golden':
            paths = sorted((folder / 'frames').glob('*.png'))
            result = module.add_cases(folder / 'report', folder / 'frames', paths[0],
                                      golden=folder / 'golden', source='bench')
            if result:
                result = read_json(folder / 'golden/labels.json')
        elif name == 'gamebar_report':
            windows, pending = module.scan(folder / 'captures', folder / 'runtime')
            events = []
            for i, (clip, w) in enumerate(zip(clips, sorted(windows, key=lambda w: w['start']))):
                at = w['start']
                events.extend([dict(run=i, kind='start', at=at + 1100, clips=[clip.name]),
                               dict(run=i, kind='stall', at=at + 1500, seconds=0.3),
                               dict(run=i, kind='end', at=at + 1700, reason='ended')])
            totals = module.report(events, windows)
            result = [windows, pending, sorted(totals.items())]
        else:
            sys.argv = [name, str(folder / 'tracking'), '--manifest', str(MANIFEST), '--jobs', str(jobs)]
            module.main()
            result = read_json(folder / 'tracking/videos.json')
    elapsed = (perf_counter() - start) * 1000
    # RUSAGE_CHILDREN は子プロセス 1 個あたりの最大値で、同時 RSS の合計とは異なる。
    usage = max(resource.getrusage(who).ru_maxrss for who in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN))
    return elapsed, usage * (1 if sys.platform == 'darwin' else 1024), digest(result)


NODE_JSON = """
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const text = fs.readFileSync(process.argv[1], 'utf8');
const times = [];
for (let i = 0; i < 11; ++i) {
  const start = performance.now();
  JSON.parse(text);
  times.push(performance.now() - start);
}
global.gc();
const before = process.memoryUsage().heapUsed;
const retained = JSON.parse(text);
global.gc();
const heap = process.memoryUsage().heapUsed - before;
if (!retained.clips.length) throw Error('Expected clips');
console.log(JSON.stringify([times.sort((a, b) => a - b)[5], heap]));
"""


def metadata(path):
    from statistics import median

    text = path.read_text(encoding='utf-8')
    times = []
    for _ in range(11):
        start = perf_counter()
        json.loads(text)
        times.append((perf_counter() - start) * 1000)
    node_ms, node_heap = json.loads(subprocess.check_output(['node', '--expose-gc', '-e', NODE_JSON, str(path)]))
    return dict(python_parse=(median(times), 'ms'), node_parse=(node_ms, 'ms'),
                node_heap=(node_heap, 'bytes'), size=(path.stat().st_size, 'bytes'))


def main():
    if len(sys.argv) > 1:
        _, name, folder, jobs = sys.argv
        print(json.dumps(run_case(name, Path(folder), int(jobs))))
        return

    quick = os.environ.get('BENCH_QUICK') == '1'
    # 子プロセス間で BLAS のスレッド数と録画時刻の解釈を揃える。
    os.environ.update(OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='1', TZ='UTC')
    metrics = {}

    def add(key, value, unit):
        metrics[key] = dict(value=value, unit=unit, better='lower')

    with tempfile.TemporaryDirectory(prefix='tools-analysis-') as tmp:
        folder = Path(tmp)
        prepare(folder, quick)
        for name in TOOLS:
            jobs = os.environ.get('BENCH_JOBS', '4')
            result = subprocess.check_output([sys.executable, __file__, name, str(folder), jobs], text=True)
            ms, rss, sha = json.loads(result)
            print(f'{name}: {sha}', file=sys.stderr)
            add(f'{name}_time', ms, 'ms')
            add(f'{name}_peak_rss', rss, 'bytes')

    for key, (value, unit) in metadata(VIDEOS / 'videos.json').items():
        add(f'videos_json_{key}', value, unit)
    print(json.dumps(dict(area='tools-analysis', metrics=metrics)))


if __name__ == '__main__':
    main()
