import json
import subprocess
import sys
from pathlib import Path

from tools import video_diag_report as r

T0 = 1_765_000_000_000
A = '腕組み→待機.mp4'
B = '腕組み→腕組み_話す2.mp4'
HOUR = 60 * 60 * 1000


def ev(kind, run, at, clip=A, **extra):
    row = {'at': at, 'kind': kind, 'run': run}
    if kind not in ('start', 'end'):
        row.update(clip=clip, seconds=0.5, **extra)
    return row


def test_counts_by_kind_and_per_run_distribution():
    rows = [
        ev('start', 'r1', T0), ev('stall', 'r1', T0 + 100), ev('seek', 'r1', T0 + 9000, dropped=1, total=10),
        ev('switch', 'r1', T0 + 20000), ev('end', 'r1', T0 + 30000),
        ev('start', 'r2', T0 + 40000), ev('end', 'r2', T0 + 41000),
        ev('start', 'r3', T0 + 50000), ev('stall', 'r3', T0 + 51000), ev('gap', 'r3', T0 + 51500),
        ev('frameLag', 'r3', T0 + 52000),
    ]
    out = r.summarize(rows)
    assert out['kinds'] == {'start': 3, 'end': 2, 'stall': 2, 'seek': 1, 'switch': 1, 'gap': 1, 'frameLag': 1}
    assert out['runs'] == 3
    assert out['per_run']['r1'] == {'stall': 1, 'seek': 1, 'switch': 1}
    assert out['per_run']['r2'] == {'stall': 0, 'seek': 0, 'switch': 0}
    # stall+seek+switch の合計で分布: r2=0, r3=1, r1=3
    assert out['distribution'] == {'0': 1, '1-2': 1, '3+': 1}


def test_chain_seek_stall_seek_within_same_run_and_clip():
    rows = [
        ev('start', 'r1', T0),
        ev('seek', 'r1', T0 + 1000), ev('stall', 'r1', T0 + 2400), ev('seek', 'r1', T0 + 3800),  # 連鎖
        ev('start', 'r2', T0 + 10000),
        ev('seek', 'r2', T0 + 11000), ev('stall', 'r2', T0 + 12600), ev('seek', 'r2', T0 + 13000),  # 1.6秒あいて不成立
        ev('start', 'r3', T0 + 20000),
        ev('seek', 'r3', T0 + 21000), ev('stall', 'r3', T0 + 21500, clip=B), ev('seek', 'r3', T0 + 22000),  # 別clip
        ev('start', 'r4', T0 + 30000),
        ev('seek', 'r4', T0 + 31000), ev('stall', 'r4', T0 + 31500),  # 2本目のseekがない
        ev('seek', 'r5', T0 + 31600),  # 別run
    ]
    out = r.summarize(rows)
    assert out['chains'] == 1
    assert out['chain_runs'] == 1
    assert out['chain_run_ratio'] == 0.2


def test_chain_counts_each_triple_and_runs_once():
    rows = [ev('seek', 'r1', T0), ev('stall', 'r1', T0 + 500), ev('seek', 'r1', T0 + 1000),
            ev('stall', 'r1', T0 + 1500), ev('seek', 'r1', T0 + 2000)]
    out = r.summarize(rows)
    assert out['chains'] == 2
    assert out['chain_runs'] == 1
    assert out['chain_run_ratio'] == 1.0


def test_seek_drop_ratio_median_skips_missing_or_zero_total():
    rows = [ev('seek', 'r1', T0, dropped=1, total=10), ev('seek', 'r1', T0 + 5000, dropped=3, total=10),
            ev('seek', 'r1', T0 + 9000, dropped=5, total=10), ev('seek', 'r1', T0 + 15000),
            ev('seek', 'r1', T0 + 19000, dropped=0, total=0)]
    assert r.summarize(rows)['seek_drop_ratio_median'] == 0.3
    assert r.summarize([ev('start', 'r1', T0)])['seek_drop_ratio_median'] is None


def test_hourly_stalls_per_run():
    rows = [ev('start', 'r1', T0), ev('stall', 'r1', T0 + 1000), ev('start', 'r2', T0 + 2000),
            ev('start', 'r3', T0 + HOUR + 10), ev('stall', 'r3', T0 + HOUR + 20), ev('stall', 'r3', T0 + HOUR + 30),
            ev('stall', 'r3', T0 + HOUR + 40), ev('start', 'r4', T0 + 3 * HOUR)]
    out = r.summarize(rows)
    assert out['hourly'] == [
        {'hour': 0, 'runs': 2, 'stalls': 1, 'stalls_per_run': 0.5},
        {'hour': 1, 'runs': 1, 'stalls': 3, 'stalls_per_run': 3.0},
        {'hour': 2, 'runs': 0, 'stalls': 0, 'stalls_per_run': None},
        {'hour': 3, 'runs': 1, 'stalls': 0, 'stalls_per_run': 0.0},
    ]


def test_broken_rows_are_counted_and_skipped():
    rows = ['{"at": %d, "kind": "start", "run": "r1"}' % T0, '{not json', '[1, 2]', '',
            json.dumps({'kind': 'stall', 'run': 'r1'}),  # at がない
            json.dumps(ev('stall', 'r1', T0 + 100))]
    out = r.summarize(rows)
    assert out['broken'] == 3  # 空行は数えない
    assert out['kinds'] == {'start': 1, 'end': 0, 'stall': 1, 'seek': 0, 'switch': 0, 'gap': 0, 'frameLag': 0}


def test_cli_reads_path_and_prints_json(tmp_path):
    path = tmp_path / 'diag.jsonl'
    path.write_text('\r\n'.join(json.dumps(x, ensure_ascii=False) for x in
                                [ev('start', 'r1', T0), ev('stall', 'r1', T0 + 10)]) + '\r\nbroken\r\n', encoding='utf-8')
    root = Path(__file__).resolve().parents[1]
    done = subprocess.run([sys.executable, str(root / 'tools' / 'video_diag_report.py'), str(path)],
                          capture_output=True, text=True, encoding='utf-8', check=True)
    out = json.loads(done.stdout)
    assert out['broken'] == 1 and out['kinds']['stall'] == 1 and out['runs'] == 1
