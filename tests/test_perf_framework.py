"""bench/run.py の中央値・集約・比較と --check の終了コードを偽データで確かめる。"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import pytest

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


def test_compare_decimal_ratio_and_floor_boundaries():
    base = {'a': {'hit_rate': 0.8, 'wait_ms': 20.4, 'short_wait_ms': 1.4}}
    at_limits = {'a': {'hit_rate': 0.6, 'wait_ms': 25.5, 'short_wait_ms': 6.4}}
    assert compare(base, at_limits) == ([], [])
    over = {'a': {'hit_rate': 0.5999999999999999, 'wait_ms': 25.500000000000004,
                  'short_wait_ms': 6.400000000000001}}
    assert keys(compare(base, over)[0]) == {('a', key) for key in over['a']}


@pytest.mark.parametrize(('area', 'key', 'base_value'), [
    ('server', 'video_diag_append_ops_s', 40_000),
    ('avatar-player', 'pose_calls_before_first_render', 4),
])
def test_compare_direction_exceptions(area, key, base_value):
    base = {area: {key: base_value}}
    higher, lower = base_value * 3 // 2, base_value // 2
    assert compare(base, {area: {key: higher}}) == ([], [])
    assert keys(compare(base, {area: {key: lower}})[0]) == {(area, key)}
    assert keys(compare({'other': {key: base_value}}, {'other': {key: higher}})[0]) == {('other', key)}


def test_compare_throughput_floor():
    key = 'video_diag_append_ops_s'
    base = {'server': {key: 30_000}}
    assert compare(base, {'server': {key: 20_000}}) == ([], [])
    assert keys(compare(base, {'server': {key: 19_999}})[0]) == {('server', key)}


@pytest.mark.parametrize(('area', 'key', 'floor'), [
    ('avatar-core', 'mouthTrack_48k_60s_mono', 5),
    ('avatar-core', 'videoPlan_60s_20cues', 5),
    ('avatar-core', 'steadyFrames_heap_all_clips', 5),
    ('avatar-core', 'mouthMatrix_per_call', 5000),
    ('avatar-player', 'video_frame_us', 5000),
    ('tv', 'crt_video_frame_us', 5000),
    ('runtime', 'span_quiet_32b_48k_2ch', 5),
    ('runtime', 'onset_16b_24k_1ch_1s_silent', 5),
    ('runtime', 'read_wav', 5),
    ('runtime', 'speech_mock_peak_alloc', 65536),
    ('tools-analysis', 'mouth_track_time', 5),
    ('tools-analysis', 'mouth_track_peak_rss', 65536),
    ('tools-analysis', 'videos_json_node_heap', 65536),
    ('tools-analysis', 'videos_json_python_parse', 5),
    ('runtime', 'video_processes_per_call', 0),
    ('tv', 'crt_video_60fps_96ticks_uploads', 0),
    ('server', 'conditional_get_bytes', 65536),
    ('runtime', 'unrecognized', 0),
    ('tools-analysis', 'unknown_time', 0),
    ('tv', 'unknown_us', 0),
    ('avatar-core', 'unknown_per_call', 0),
    ('tools-analysis', 'videos_json_size', 0),
])
def test_compare_floor_exceptions(area, key, floor):
    base = {area: {key: 0}}
    assert compare(base, {area: {key: floor}}) == ([], [])
    assert keys(compare(base, {area: {key: floor + 1}})[0]) == {(area, key)}


@pytest.fixture
def fake_bench(tmp_path):
    path = tmp_path / 'fake_bench.py'
    marker = tmp_path / 'started'
    path.write_text(
        f'from pathlib import Path\nPath({str(marker)!r}).touch()\n'
        "import json, os\n"
        "quick = os.environ.get('BENCH_QUICK')\n"
        "assert quick in (None, '1'), quick\n"
        "print(json.dumps({'area': 'fake', 'metrics': {'x_ms': 200, 'quick_present': int(quick is not None)}}))\n",
        encoding='utf-8',
    )
    return path, marker


def run_fake(path, *args, runner=RUN):
    return subprocess.run(
        [sys.executable, str(runner), '--bench-dir', str(path.parent), *args],
        capture_output=True, text=True,
    )


@pytest.mark.parametrize('quick', [False, True])
def test_quick_child_environment(fake_bench, monkeypatch, quick):
    path, _ = fake_bench
    monkeypatch.setenv('BENCH_QUICK', '1')
    args = ['--quick'] if quick else []
    result = run_fake(path, '--repeat', '1', *args)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)['areas']['fake']['quick_present'] == int(quick)


@pytest.mark.parametrize('git_body', ['exit 7', 'exit 0', 'echo unknown'])
def test_git_sha_required_before_running(fake_bench, monkeypatch, git_body):
    path, marker = fake_bench
    folder = path.parent / 'bin'
    folder.mkdir()
    git = folder / 'git'
    git.write_text(f'#!/bin/sh\n{git_body}\n', encoding='utf-8')
    git.chmod(0o755)
    monkeypatch.setenv('PATH', str(folder))
    out = path.parent / 'out.json'
    result = run_fake(path, '--repeat', '1', '--out', str(out))
    assert result.returncode != 0
    assert 'Git commit SHA' in result.stderr
    assert 'unknown' not in result.stderr
    assert result.stdout == ''
    assert not out.exists() and not marker.exists()


@pytest.mark.parametrize('repeat', ['0', '-1', '1.5'])
def test_repeat_must_be_a_positive_integer(fake_bench, repeat):
    path, marker = fake_bench
    result = run_fake(path, '--repeat', repeat, '--check')
    assert result.returncode == 2
    assert '--repeat' in result.stderr and 'positive integer' in result.stderr
    assert result.stdout == ''
    assert not marker.exists()


def save_fake_baseline(path, value, quick):
    path.write_text(json.dumps({'areas': {'fake': {'x_ms': value, 'quick_present': int(quick)}},
                                'quick': quick}), encoding='utf-8')


def test_check_reads_baseline_before_writing_to_same_file(fake_bench):
    path, _ = fake_bench
    baseline = path.parent / 'baseline.json'
    save_fake_baseline(baseline, 100, False)
    result = run_fake(path, '--repeat', '1', '--check', '--baseline', str(baseline), '--out', str(baseline))
    assert result.returncode == 1
    assert 'fake.x_ms 100 -> 200' in result.stdout
    assert json.loads(baseline.read_text(encoding='utf-8'))['areas']['fake']['x_ms'] == 200


def test_check_reads_baseline_before_running(fake_bench):
    path, marker = fake_bench
    baseline = path.parent / 'missing.json'
    result = run_fake(path, '--repeat', '1', '--check', '--baseline', str(baseline))
    assert result.returncode != 0
    assert 'baseline' in result.stderr
    assert result.stdout == ''
    assert not marker.exists()


@pytest.mark.parametrize(('source', 'message'), [
    ('raise SystemExit(7)', 'exited with status 7'),
    ('print(" ")', 'produced no output'),
    ('print("{}"); print("invalid")', 'invalid benchmark JSON'),
    ('print("[]")', 'invalid benchmark JSON'),
    ('print(\'{"area":"fake","metrics":{"x":{}}}\')', 'invalid benchmark JSON'),
])
def test_benchmark_errors_name_the_benchmark(fake_bench, source, message):
    path, _ = fake_bench
    path.write_text(source, encoding='utf-8')
    out = path.parent / 'out.json'
    result = run_fake(path, '--repeat', '1', '--out', str(out))
    assert result.returncode != 0
    assert f'{path.name}: {message}' in result.stderr
    assert result.stdout == ''
    assert not out.exists()


def test_benchmark_output_decode_error(fake_bench, monkeypatch):
    path, _ = fake_bench
    monkeypatch.setenv('PYTHONUTF8', '1')
    path.write_text(
        'import sys\n'
        'sys.stdout.buffer.write(b\'{"area":"fake","metrics":{"x_ms":1}}\\n\\xff\\n\')\n',
        encoding='utf-8',
    )
    out = path.parent / 'out.json'
    result = run_fake(path, '--repeat', '1', '--out', str(out))
    assert result.returncode != 0
    assert f'{path.name}: could not decode benchmark output' in result.stderr
    assert 'Traceback' not in result.stderr
    assert result.stdout == ''
    assert not out.exists()


@pytest.mark.parametrize(('quick', 'explicit'), [(False, False), (True, False), (False, True), (True, True)])
def test_check_selects_baseline(fake_bench, monkeypatch, quick, explicit):
    path, _ = fake_bench
    monkeypatch.delenv('BENCH_QUICK', raising=False)
    runner = path.parent / 'bench' / 'run.py'
    runner.parent.mkdir()
    shutil.copyfile(RUN, runner)
    perf = path.parent / 'docs' / 'perf'
    perf.mkdir(parents=True)
    save_fake_baseline(perf / 'baseline.json', 200, False)
    save_fake_baseline(perf / 'baseline-quick.json', 200, True)
    custom = perf / 'custom.json'
    save_fake_baseline(custom, 100, quick)
    folder = path.parent / 'bin'
    folder.mkdir()
    git = folder / 'git'
    git.write_text('#!/bin/sh\necho abc1234\n', encoding='utf-8')
    git.chmod(0o755)
    monkeypatch.setenv('PATH', str(folder))
    args = ['--repeat', '1', '--check']
    if quick:
        args.append('--quick')
    if explicit:
        args.extend(['--baseline', str(custom)])
    result = run_fake(path, *args, runner=runner)
    assert result.returncode == int(explicit), result.stderr
    assert ('fake.x_ms 100 -> 200' in result.stdout) is explicit
    assert 'quick=' not in result.stderr


def write_fake_video_plan(tmp_path, quick, first, followup, count):
    key = 'videoPlan_60s_20cues'
    path = tmp_path / 'avatar_core.bench.cjs'
    marker = tmp_path / 'runs'
    path.write_text(
        'const fs = require("node:fs");\n'
        f'const marker = {json.dumps(str(marker))};\n'
        f'const value = fs.existsSync(marker) ? {followup} : {first};\n'
        'fs.appendFileSync(marker, "run\\n");\n'
        f'console.log(JSON.stringify({{area: "avatar-core", metrics: {{{key}: value, count: {count}}}}}));\n',
        encoding='utf-8',
    )
    baseline = tmp_path / 'baseline.json'
    baseline.write_text(json.dumps({'areas': {'avatar-core': {key: 12.61, 'count': 100}}, 'quick': quick}),
                        encoding='utf-8')
    return path, baseline, marker, key


def test_check_compares_saved_short_video_plan_to_original_baseline(tmp_path):
    path, baseline, marker, key = write_fake_video_plan(tmp_path, True, 36.408, 12.8, 100)
    result = run_fake(path, '--quick', '--repeat', '1', '--check', '--baseline', str(baseline),
                      '--out', str(baseline))

    assert json.loads(baseline.read_text(encoding='utf-8'))['areas']['avatar-core'][key] == 36.408
    assert result.returncode == 1, result.stderr
    assert f'悪化: avatar-core.{key} 12.61 -> 36.408' in result.stdout
    assert marker.read_text(encoding='utf-8').splitlines() == ['run']


@pytest.mark.parametrize(('quick', 'first', 'followup', 'count', 'runs', 'status'), [
    (True, 36.408, 12.8, 100, 6, 0),
    (True, 36.408, 20.0, 100, 6, 1),
    (True, 36.408, 12.8, 200, 6, 1),
    (True, 12.8, 36.408, 100, 1, 0),
    (False, 36.408, 12.8, 100, 1, 1),
])
def test_check_confirms_short_video_plan_regression(tmp_path, quick, first, followup, count, runs, status):
    path, baseline, marker, key = write_fake_video_plan(tmp_path, quick, first, followup, count)
    args = ['--quick'] if quick else []
    result = run_fake(path, '--repeat', '1', '--check', '--baseline', str(baseline), *args)

    assert result.returncode == status, result.stderr
    assert len(marker.read_text(encoding='utf-8').splitlines()) == runs
    assert (f'悪化: avatar-core.{key}' in result.stdout) is (status == 1 and count == 100)
    assert ('悪化: avatar-core.count' in result.stdout) is (count == 200)
    assert json.loads(result.stdout.splitlines()[0])['areas']['avatar-core'][key] == first


def write_slow_video_plan_core(tmp_path, cold_calls):
    """videoPlan の20件の身ぶり呼び出しだけを、通常2 ms・最初の cold_calls 回は60 ms 余分に待たせる偽の実装。"""
    real = Path(__file__).resolve().parents[1] / 'web/avatar-core.js'
    core = tmp_path / 'slow-core.js'
    core.write_text(
        f'const real = require({json.dumps(str(real))});\n'
        'let calls = 0;\n'
        'const wait = ms => { const end = process.hrtime.bigint() + BigInt(ms * 1e6); while (process.hrtime.bigint() < end); };\n'
        'module.exports = {...real, videoPlan(graph, duration, cues) {\n'
        '  if (cues.length !== 20) return real.videoPlan(graph, duration, cues);\n'
        f'  calls++; wait({cold_calls} < 0 || calls <= {cold_calls} ? 62 : 2); return {{}};\n'
        '}};\n',
        encoding='utf-8',
    )
    bench = tmp_path / 'bench'
    bench.mkdir()
    (bench / 'avatar_core.bench.cjs').symlink_to(RUN.parent / 'avatar_core.bench.cjs')
    baseline = tmp_path / 'baseline.json'
    baseline.write_text(json.dumps({'areas': {'avatar-core': {'videoPlan_60s_20cues': 2}}, 'quick': True}),
                        encoding='utf-8')
    return core, bench, baseline


@pytest.mark.parametrize(('cold_calls', 'status'), [
    (0, 0),    # 悪化なし
    (2, 0),    # プロセス内の最初の2試行だけ遅い（JIT の冷え）。ウォームアップで結果に含めない
    (-1, 1),   # 全試行が遅い継続的な悪化（25%超かつ下限5 ms超）は、再計測後も終了コード1
])
def test_check_video_plan_warmup_absorbs_cold_trials_only(tmp_path, monkeypatch, cold_calls, status):
    core, bench, baseline = write_slow_video_plan_core(tmp_path, cold_calls)
    monkeypatch.setenv('AVATAR_CORE', str(core))
    result = subprocess.run(
        [sys.executable, str(RUN), '--bench-dir', str(bench), '--quick', '--repeat', '1', '--check',
         '--baseline', str(baseline)], capture_output=True, text=True)

    assert result.returncode == status, result.stdout + result.stderr
    assert ('悪化: avatar-core.videoPlan_60s_20cues' in result.stdout) is (status == 1)
    value = json.loads(result.stdout.splitlines()[0])['areas']['avatar-core']['videoPlan_60s_20cues']
    assert (value > 60) is (status == 1), value
