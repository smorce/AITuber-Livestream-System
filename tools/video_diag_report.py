"""TVの映像の乱れの記録（.runtime/video-diagnostics.jsonl）を集計する。

『停止の連鎖』（同じ発話・同じ動画で seek→stall→seek が各1.5秒以内）と、
『長時間運転での悪化』（記録の最初から60分ごとの、発話あたり stall 数）を数字で出す。
使い方: python tools/video_diag_report.py [path]   （JSON を標準出力に出す）
"""
from collections import defaultdict
import json
from pathlib import Path
import statistics
import sys

ROOT = Path(__file__).resolve().parents[1]
DEFAULT = ROOT / '.runtime' / 'video-diagnostics.jsonl'
KINDS = ('start', 'end', 'stall', 'seek', 'switch', 'gap', 'frameLag')
COUNTED = ('stall', 'seek', 'switch')
CHAIN_MS = 1500
BIN_MS = 60 * 60 * 1000


def _valid(row):
    return (isinstance(row, dict) and row.get('kind') in KINDS and isinstance(row.get('run'), str)
            and type(row.get('at')) is int)


def _chains(events):
    """時刻順の seek/stall の並びから、隣り合う seek→stall→seek（各1.5秒以内）を数える。"""
    count = 0
    for a, b, c in zip(events, events[1:], events[2:]):
        if ((a['kind'], b['kind'], c['kind']) == ('seek', 'stall', 'seek')
                and 0 <= b['at'] - a['at'] <= CHAIN_MS and 0 <= c['at'] - b['at'] <= CHAIN_MS):
            count += 1
    return count


def summarize(rows):
    """rows は dict か JSON 文字列の並び。壊れた行は broken に数えて読み飛ばす（空行は無視）。"""
    broken = 0
    valid = []
    for row in rows:
        if isinstance(row, str):
            if not row.strip():
                continue
            try:
                row = json.loads(row)
            except ValueError:
                broken += 1
                continue
        if not _valid(row):
            broken += 1
            continue
        valid.append(row)
    valid.sort(key=lambda x: x['at'])

    kinds = dict.fromkeys(KINDS, 0)
    per_run = {}
    first_at = {}
    streams = defaultdict(list)
    ratios = []
    for row in valid:
        kind, run = row['kind'], row['run']
        kinds[kind] += 1
        counts = per_run.setdefault(run, dict.fromkeys(COUNTED, 0))
        first_at.setdefault(run, row['at'])
        if kind in counts:
            counts[kind] += 1
        if kind in ('seek', 'stall'):
            streams[run, row.get('clip')].append(row)
        total = row.get('total')
        if kind == 'seek' and type(total) is int and total > 0 and type(row.get('dropped')) is int:
            ratios.append(row['dropped'] / total)

    distribution = {'0': 0, '1-2': 0, '3+': 0}
    for counts in per_run.values():
        n = sum(counts.values())
        distribution['0' if n == 0 else '1-2' if n <= 2 else '3+'] += 1

    chains = 0
    chain_runs = set()
    for (run, _clip), events in streams.items():
        n = _chains(events)
        chains += n
        if n:
            chain_runs.add(run)

    hourly = []
    if valid:
        origin = valid[0]['at']
        bins = (valid[-1]['at'] - origin) // BIN_MS + 1
        runs_in = [0] * bins
        stalls_in = [0] * bins
        for at in first_at.values():
            runs_in[(at - origin) // BIN_MS] += 1
        for row in valid:
            if row['kind'] == 'stall':
                stalls_in[(row['at'] - origin) // BIN_MS] += 1
        hourly = [{'hour': i, 'runs': runs_in[i], 'stalls': stalls_in[i],
                   'stalls_per_run': round(stalls_in[i] / runs_in[i], 3) if runs_in[i] else None}
                  for i in range(bins)]

    return {
        'rows': len(valid),
        'broken': broken,
        'kinds': kinds,
        'runs': len(per_run),
        'per_run': per_run,
        'distribution': distribution,
        'chains': chains,
        'chain_runs': len(chain_runs),
        'chain_run_ratio': round(len(chain_runs) / len(per_run), 3) if per_run else None,
        'seek_drop_ratio_median': round(statistics.median(ratios), 4) if ratios else None,
        'hourly': hourly,
    }


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    path = Path(argv[0]) if argv else DEFAULT
    with open(path, encoding='utf-8', errors='replace') as f:
        out = summarize(f)
    json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
    print()


if __name__ == '__main__':
    main()
