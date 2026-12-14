"""bench/ のベンチをまとめて実行し、中央値の集約・記録・baseline との比較を行う（標準ライブラリのみ）。

使い方（作業コピーのルートで）:
    python3 bench/run.py                      # 全ベンチを3回ずつ実行して集約JSONを表示
    python3 bench/run.py --quick --check      # 短縮構成で実行し docs/perf/baseline.json と比べる
    python3 bench/run.py --repeat 5 --out docs/perf/baseline.json --record

bench/*.bench.cjs は node、bench/*_bench.py は sys.executable で、作業コピーのルートを cwd として実行し、
標準出力の最終行の JSON（{"area":..., "metrics":{...}}）を集める。
"""
import argparse
from datetime import date
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
RATIO = 0.25
# キー末尾ごとの悪化の下限（この量以下の悪化は誤差として無視する）。
FLOORS = (('_ms', 5.0), ('_mb', 5.0), ('_bytes', 64 * 1024))
HIGHER_IS_BETTER = ('_rate', '_fps')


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


def floor_of(key):
    for suffix, floor in FLOORS:
        if key.endswith(suffix):
            return floor
    return 0.0


def compare(baseline, current):
    """{area: {key: 値}} どうしを比べ、(悪化の一覧, 警告の一覧) を返す。

    悪化量が baseline の25%超、かつキー末尾で決まる下限超のときに悪化とする。
    末尾 _rate / _fps は大きいほど良いので向きを逆にする。baseline にない領域・項目は警告のみ。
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
            worse = base - value if key.endswith(HIGHER_IS_BETTER) else value - base
            if worse > abs(base) * RATIO and worse > floor_of(key):
                regressions.append(dict(area=area, key=key, baseline=base, current=value, worse=worse))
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
    result = subprocess.run(command, cwd=ROOT, env=env, stdout=subprocess.PIPE, text=True)
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    if result.returncode or not lines:
        sys.exit(f'{path.name}: 失敗しました（終了コード {result.returncode}）')
    return json.loads(lines[-1])


def short_sha():
    try:
        return subprocess.check_output(['git', 'rev-parse', '--short', 'HEAD'], cwd=ROOT, text=True,
                                       stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.CalledProcessError):
        return 'unknown'


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--quick', action='store_true', help='BENCH_QUICK=1 を付けて短縮構成で測る')
    parser.add_argument('--repeat', type=int, default=3, help='各ベンチの実行回数（既定3。中央値をとる）')
    parser.add_argument('--out', type=Path, help='集約JSONの書き出し先')
    parser.add_argument('--record', action='store_true', help='docs/perf/history/<日付>-<短いsha>.json に保存する')
    parser.add_argument('--check', action='store_true', help='baseline と比べ、悪化があれば終了コード1')
    parser.add_argument('--baseline', type=Path, default=ROOT / 'docs/perf/baseline.json')
    parser.add_argument('--bench-dir', type=Path, default=ROOT / 'bench', help=argparse.SUPPRESS)
    args = parser.parse_args()

    runs = []
    for path in bench_files(args.bench_dir):
        for i in range(args.repeat):
            print(f'{path.name} ({i + 1}/{args.repeat})', file=sys.stderr)
            runs.append(run_bench(path, args.quick))
    sha, today = short_sha(), date.today().isoformat()
    result = dict(commit=sha, date=today, quick=args.quick, repeat=args.repeat, areas=aggregate(runs))

    print(json.dumps(result, ensure_ascii=False))
    if args.out:
        write_json(args.out, result)
    if args.record:
        write_json(ROOT / 'docs/perf/history' / f'{today}-{sha}.json', result)
    if args.check:
        saved = json.loads(args.baseline.read_text(encoding='utf-8'))
        regressions, warnings = compare(saved['areas'], result['areas'])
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
