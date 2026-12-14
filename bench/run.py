"""bench/ のベンチをまとめて実行し、中央値の集約・記録・baseline との比較を行う（標準ライブラリのみ）。

使い方（作業コピーのルートで）:
    python3 bench/run.py                      # 全ベンチを3回ずつ実行して集約JSONを表示
    python3 bench/run.py --quick --check      # 短縮構成で実行し docs/perf/baseline-quick.json と比べる
    python3 bench/run.py --repeat 5 --out docs/perf/baseline.json --record

bench/*.bench.cjs は node、bench/*_bench.py は sys.executable で、作業コピーのルートを cwd として実行し、
標準出力の最終行の JSON（{"area":..., "metrics":{...}}）を集める。
"""
import argparse
from datetime import date
from decimal import Decimal
import json
import math
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
RATIO = Decimal('0.25')
# キー末尾ごとの悪化の下限（この量以下の悪化は誤差として無視する）。
MS_FLOOR = 5
US_FLOOR = MS_FLOOR * 1000
MB_FLOOR = 5
BYTES_FLOOR = 64 * 1024
FLOORS = (('_ms', MS_FLOOR), ('_mb', MB_FLOOR), ('_bytes', BYTES_FLOOR))
HIGHER_IS_BETTER = ('_rate', '_fps')
HIGHER_IS_BETTER_EXCEPTIONS = {
    ('avatar-player', 'pose_calls_before_first_render'),
    ('server', 'video_diag_append_ops_s'),
}
# 単位が末尾の規則に合わない既存項目を、各ベンチの実際の単位で扱う。
ANALYSIS_TOOLS = (
    'mouth_track', 'face_regions', 'clip_timing', 'transition_qa', 'even_motion',
    'transition_report', 'qa_golden', 'gamebar_report', 'build_avatar_videos',
)
FLOOR_EXCEPTIONS = {
    'avatar-core': {
        'steadyFrames_all_clips': MS_FLOOR, 'steadyFrames_heap_all_clips': MB_FLOOR,
        'videoRoute_all_pairs_cold': MS_FLOOR, 'videoRoute_all_pairs_warm': MS_FLOOR,
        'vowelOf_48k_40ms': US_FLOOR, 'smoothShapes_60s': US_FLOOR,
        **{f'{name}_per_call': US_FLOOR for name in (
            'mouthState', 'mouthMixAt', 'openingAt', 'jawAt', 'videoAt', 'faceWeights',
            'breathAt', 'bodyMotion', 'avatarOpacity', 'mouthPoseAt', 'mouthMatrix',
        )},
    },
    'avatar-player': dict.fromkeys(
        ('video_frame_us', 'still_speaking_frame_us', 'still_idle_frame_us'), US_FLOOR,
    ),
    'tv': dict.fromkeys((
        'chat_interval_us', 'crt_avatar_frame_us', 'crt_still_frame_us', 'crt_video_frame_us',
        'tv_fixed_tick_us', 'tv_preview_tick_us', 'tv_suspended_tick_us',
    ), US_FLOOR),
    'runtime': {
        **dict.fromkeys((
            'encode_mock', 'fill_gestures', 'gesture_filter_single_chars', 'gesture_filter_tokens',
            'read_wav', 'segment_candidates', 'speech_mock', 'spoken_length',
            'text_anchors', 'video_mock', 'wav_duration',
        ), MS_FLOOR),
        'speech_mock_peak_alloc': BYTES_FLOOR, 'video_mock_peak_alloc': BYTES_FLOOR,
    },
    # 短縮5試行と独立3試行で観測した全幅 9943.1 ops/s を切り上げる。
    'server': {'video_diag_append_ops_s': 10_000},
    'tools-analysis': {
        **{f'{name}_time': MS_FLOOR for name in ANALYSIS_TOOLS},
        **{f'{name}_peak_rss': BYTES_FLOOR for name in ANALYSIS_TOOLS},
        'videos_json_node_parse': MS_FLOOR, 'videos_json_python_parse': MS_FLOOR,
        'videos_json_node_heap': BYTES_FLOOR,
    },
}
MS_PREFIXES = {
    'avatar-core': ('mouthLevels_', 'mouthTrack_', 'videoLead_60s_', 'videoPlan_60s_', 'videoSpeech_60s_'),
    'runtime': ('onset_16b_', 'onset_32b_', 'span_16b_', 'span_32b_', 'span_quiet_32b_', 'span_quiet_pulses_32b_'),
}


def median(values):
    return statistics.median(values)


def aggregate(runs):
    """[{"area":..., "metrics":{key: 値 または {"value":値,...}}}, ...] を {area: {key: 中央値}} にまとめる。"""
    samples = {}
    for run in runs:
        area = samples.setdefault(run['area'], {})
        for key, item in run['metrics'].items():
            value = item['value'] if isinstance(item, dict) else item
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                continue
            area.setdefault(key, []).append(value)
    return {area: {key: median(values) for key, values in metrics.items()}
            for area, metrics in samples.items()}


def floor_of(area, key):
    exceptions = FLOOR_EXCEPTIONS.get(area, {})
    if key in exceptions:
        return exceptions[key]
    for suffix, floor in FLOORS:
        if key.endswith(suffix):
            return floor
    if key.startswith(MS_PREFIXES.get(area, ())):
        return MS_FLOOR
    return 0


def compare(baseline, current):
    """{area: {key: 値}} どうしを比べ、(悪化の一覧, 警告の一覧) を返す。

    悪化量が baseline の25%超、かつ項目ごとの下限超のときに悪化とする。
    末尾 _rate / _fps と例外表の指定項目は大きいほど良い。baseline にない領域・項目は警告のみ。
    """
    regressions, warnings = [], []
    for area, metrics in current.items():
        if area not in baseline:
            warnings.append(f'{area}: baseline にない領域')
            continue
        for key, value in metrics.items():
            if key not in baseline[area]:
                warnings.append(f'{area}.{key}: baseline にない項目')
                continue
            base = baseline[area][key]
            higher = key.endswith(HIGHER_IS_BETTER) or (area, key) in HIGHER_IS_BETTER_EXCEPTIONS
            base_decimal = Decimal(str(base))
            delta = Decimal(str(value)) - base_decimal
            worse = -delta if higher else delta
            if worse > abs(base_decimal) * RATIO and worse > floor_of(area, key):
                amount = int(worse) if isinstance(base, int) and isinstance(value, int) else float(worse)
                regressions.append(dict(area=area, key=key, baseline=base, current=value, worse=amount))
    for area, metrics in baseline.items():
        for key in metrics:
            if key not in current.get(area, {}):
                warnings.append(f'{area}.{key}: 今回の計測にない項目')
    return regressions, warnings


def bench_files(folder):
    return sorted(folder.glob('*.bench.cjs')) + sorted(folder.glob('*_bench.py'))


def run_bench(path, quick):
    command = ['node', str(path)] if path.name.endswith('.cjs') else [sys.executable, str(path)]
    env = dict(os.environ)
    if quick:
        env['BENCH_QUICK'] = '1'
    else:
        env.pop('BENCH_QUICK', None)
    try:
        result = subprocess.run(command, cwd=ROOT, env=env, stdout=subprocess.PIPE, text=True)
    except UnicodeDecodeError:
        sys.exit(f'{path.name}: could not decode benchmark output')
    except OSError as error:
        sys.exit(f'{path.name}: could not start benchmark: {error}')
    if result.returncode:
        sys.exit(f'{path.name}: exited with status {result.returncode}')
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    if not lines:
        sys.exit(f'{path.name}: produced no output')
    try:
        payload = json.loads(lines[-1])
    except ValueError:
        sys.exit(f'{path.name}: invalid benchmark JSON on the final line')
    if (not isinstance(payload, dict) or not isinstance(payload.get('area'), str)
            or not payload['area'] or not isinstance(payload.get('metrics'), dict)):
        sys.exit(f'{path.name}: invalid benchmark JSON: expected an area and metrics object')
    for item in payload['metrics'].values():
        if isinstance(item, dict) and 'value' not in item:
            sys.exit(f'{path.name}: invalid benchmark JSON: metric object is missing its value')
        value = item['value'] if isinstance(item, dict) else item
        if isinstance(value, float) and not math.isfinite(value):
            sys.exit(f'{path.name}: invalid benchmark JSON: metric value must be finite')
    return payload


def confirm_video_plan_regression(paths, regressions):
    # 短縮構成ではこの項目のプロセス内試行が3回で、中央値の振れが大きい。
    area, key = 'avatar-core', 'videoPlan_60s_20cues'
    candidate = next((r for r in regressions if (r['area'], r['key']) == (area, key)), None)
    path = next((p for p in paths if p.name == 'avatar_core.bench.cjs'), None)
    if candidate is None or path is None:
        return

    print(f'再計測: {area}.{key}（短縮5試行）', file=sys.stderr)
    measured = aggregate(run_bench(path, quick=True) for _ in range(5))
    if key not in measured.get(area, {}):
        sys.exit(f'{path.name}: missing {area}.{key} in confirmation runs')
    value = measured[area][key]
    confirmed, _ = compare({area: {key: candidate['baseline']}}, {area: {key: value}})
    print(f'再計測の中央値: {area}.{key} {value:g} ms', file=sys.stderr)
    if not confirmed:
        regressions.remove(candidate)


def short_sha():
    try:
        sha = subprocess.check_output(['git', 'rev-parse', '--short', 'HEAD'], cwd=ROOT, text=True,
                                      stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.CalledProcessError):
        sys.exit('Could not resolve Git commit SHA with git rev-parse.')
    if not re.fullmatch(r'[0-9a-fA-F]{4,64}', sha):
        sys.exit('Git commit SHA is empty or invalid.')
    return sha


def positive_repeat(value):
    try:
        count = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError('expected a positive integer') from None
    if count < 1:
        raise argparse.ArgumentTypeError('expected a positive integer')
    return count


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--quick', action='store_true', help='BENCH_QUICK=1 を付けて短縮構成で測る')
    parser.add_argument('--repeat', type=positive_repeat, default=3, help='各ベンチの実行回数（既定3。中央値をとる）')
    parser.add_argument('--out', type=Path, help='集約JSONの書き出し先')
    parser.add_argument('--record', action='store_true', help='docs/perf/history/<日付>-<短いsha>.json に保存する')
    parser.add_argument('--check', action='store_true', help='baseline と比べ、悪化があれば終了コード1')
    parser.add_argument('--baseline', type=Path, help='比較先（既定は短縮版または通常版）')
    parser.add_argument('--bench-dir', type=Path, default=ROOT / 'bench', help=argparse.SUPPRESS)
    args = parser.parse_args()

    sha, today = short_sha(), date.today().isoformat()
    if args.check:
        filename = 'baseline-quick.json' if args.quick else 'baseline.json'
        baseline = args.baseline if args.baseline is not None else ROOT / 'docs/perf' / filename
        try:
            saved = json.loads(baseline.read_text(encoding='utf-8'))
        except (OSError, ValueError) as error:
            sys.exit(f'Could not read baseline {baseline}: {error}')

    paths = bench_files(args.bench_dir)
    runs = []
    for path in paths:
        for i in range(args.repeat):
            print(f'{path.name} ({i + 1}/{args.repeat})', file=sys.stderr)
            runs.append(run_bench(path, args.quick))
    result = dict(commit=sha, date=today, quick=args.quick, repeat=args.repeat, areas=aggregate(runs))

    if args.check:
        regressions, warnings = compare(saved['areas'], result['areas'])
        if args.quick and saved.get('quick') is True and not (args.out or args.record):
            confirm_video_plan_regression(paths, regressions)

    print(json.dumps(result, ensure_ascii=False))
    if args.out:
        write_json(args.out, result)
    if args.record:
        write_json(ROOT / 'docs/perf/history' / f'{today}-{sha}.json', result)
    if args.check:
        if saved.get('quick') != args.quick:
            warnings.insert(0, f"baseline の quick={saved.get('quick')} と今回の quick={args.quick} が違う")
        for warning in warnings:
            print(f'警告: {warning}', file=sys.stderr)
        for r in regressions:
            print(f"悪化: {r['area']}.{r['key']} {r['baseline']} -> {r['current']} (+{r['worse']:.6g})")
        if regressions:
            sys.exit(1)
        print('悪化なし', file=sys.stderr)


if __name__ == '__main__':
    main()
