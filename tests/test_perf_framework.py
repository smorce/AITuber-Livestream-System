"""bench/run.py の中央値・集約・比較と --check の終了コードを偽データで確かめる。"""
import json
from pathlib import Path
import subprocess
import sys

from bench.run import aggregate, compare, median

RUN = Path(__file__).resolve().parents[1] / 'bench/run.py'


def test_median():
    assert median([3, 1, 2]) == 2
    assert median([4, 1, 3, 2]) == 2.5
    assert median([7]) == 7


def test_aggregate_takes_median_per_metric():
    runs = [
        {'area': 'a', 'metrics': {'x_ms': {'value': 10, 'unit': 'ms'}, 'n': 1}},
        {'area': 'a', 'metrics': {'x_ms': {'value': 30, 'unit': 'ms'}, 'n': 1}},
        {'area': 'a', 'metrics': {'x_ms': {'value': 20, 'unit': 'ms'}, 'n': 1, 'label': 'text'}},
        {'area': 'b', 'metrics': {'y_bytes': 5}},
    ]
    assert aggregate(runs) == {'a': {'x_ms': 20, 'n': 1}, 'b': {'y_bytes': 5}}


def keys(regressions):
    return {(r['area'], r['key']) for r in regressions}


def test_compare_ratio_boundary():
    # 下限0の項目は25%ちょうどでは悪化にならず、超えると悪化。
    base = {'a': {'count': 100}}
    assert compare(base, {'a': {'count': 125}}) == ([], [])
    assert keys(compare(base, {'a': {'count': 125.01}})[0]) == {('a', 'count')}
    assert compare(base, {'a': {'count': 50}}) == ([], [])


def test_compare_floor_boundary():
    # 25%を大きく超えても、悪化量が下限ちょうどなら悪化にしない。
    base = {'a': {'x_ms': 1.0, 'y_mb': 1.0, 'z_bytes': 1000}}
    at_floor = {'a': {'x_ms': 6.0, 'y_mb': 6.0, 'z_bytes': 1000 + 65536}}
    assert compare(base, at_floor) == ([], [])
    over = {'a': {'x_ms': 6.01, 'y_mb': 6.01, 'z_bytes': 1000 + 65537}}
    assert keys(compare(base, over)[0]) == {('a', 'x_ms'), ('a', 'y_mb'), ('a', 'z_bytes')}
    # 下限を超えても25%以内なら悪化にしない。
    assert compare({'a': {'x_ms': 100.0}}, {'a': {'x_ms': 125.0}}) == ([], [])


def test_compare_higher_is_better():
    base = {'a': {'hit_rate': 0.5, 'draw_fps': 96}}
    assert compare(base, {'a': {'hit_rate': 0.375, 'draw_fps': 72}}) == ([], [])
    assert keys(compare(base, {'a': {'hit_rate': 0.37, 'draw_fps': 71}})[0]) == {
        ('a', 'hit_rate'), ('a', 'draw_fps')}
    assert compare(base, {'a': {'hit_rate': 1.0, 'draw_fps': 200}}) == ([], [])


def test_compare_missing_only_warns():
    base = {'a': {'x': 1, 'gone': 1}}
    regressions, warnings = compare(base, {'a': {'x': 1, 'new': 99}, 'c': {'y': 99}})
    assert regressions == []
    assert len(warnings) == 3
    assert any('c' in w for w in warnings) and any('a.new' in w for w in warnings)
    assert any('a.gone' in w for w in warnings)


FAKE = """import json, os
value = {value}
if os.environ.get('BENCH_QUICK') == '1':
    value += 1000
print('ignored line')
print(json.dumps({{'area': 'fake', 'metrics': {{'x_ms': {{'value': value, 'unit': 'ms'}}}}}}))
"""


def run_check(tmp_path, value, baseline_value, quick=False):
    bench = tmp_path / 'bench'
    bench.mkdir(exist_ok=True)
    (bench / 'fake_bench.py').write_text(FAKE.format(value=value), encoding='utf-8')
    baseline = tmp_path / 'baseline.json'
    baseline.write_text(json.dumps({'areas': {'fake': {'x_ms': baseline_value}}, 'quick': quick}))
    out = tmp_path / 'out.json'
    command = [sys.executable, str(RUN), '--bench-dir', str(bench), '--repeat', '1', '--check',
               '--baseline', str(baseline), '--out', str(out)] + (['--quick'] if quick else [])
    return subprocess.run(command, capture_output=True, text=True), out


def test_check_exit_code(tmp_path):
    ok, out = run_check(tmp_path, 100, 100)
    assert ok.returncode == 0, ok.stderr
    data = json.loads(out.read_text())
    assert data['areas'] == {'fake': {'x_ms': 100}}
    assert data['repeat'] == 1 and data['quick'] is False and data['commit'] and data['date']

    bad, _ = run_check(tmp_path, 200, 100)
    assert bad.returncode == 1
    assert 'fake.x_ms' in bad.stdout


def test_quick_sets_env(tmp_path):
    result, out = run_check(tmp_path, 100, 1100, quick=True)
    assert result.returncode == 0, result.stderr
    assert json.loads(out.read_text())['areas'] == {'fake': {'x_ms': 1100}}
