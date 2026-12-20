"""体の映像の止まり（.runtime/video-diagnostics.jsonl の stall）を、止まる直前の様子と一緒に一覧にする。

使い方: python stalls.py [--since 2026-12-20T09:00] [--last N]
trace の列は [秒, currentTime, 予定の時刻, readyState, 速度, 1=seeking+2=paused+4=描けた]。
marks の種類: 1 頭出し, 2 切り替え, 3 遅れによる seek, 4 longtask, 5 waiting, 6 再生器の作成, 8 待機への戻り始め。
"""
import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--since', help='この時刻（ローカル時刻、ISO 形式）より後の記録だけ')
parser.add_argument('--last', type=int, default=10)
parser.add_argument('--file', default=str(Path(__file__).resolve().parents[4] / '.runtime/video-diagnostics.jsonl'))
a = parser.parse_args()
since = datetime.fromisoformat(a.since).astimezone(timezone.utc).timestamp() * 1000 if a.since else 0
rows = [json.loads(line) for line in open(a.file, encoding='utf-8') if line.strip()]
starts = sum(1 for r in rows if r.get('kind') == 'start' and r.get('at', 0) >= since)
stalls = [r for r in rows if r.get('kind') == 'stall' and r.get('at', 0) >= since]
print(f'発話 {starts} 回 / 止まり {len(stalls)} 回 / 合計 {sum(r["seconds"] for r in stalls):.2f} 秒')
for r in stalls[-a.last:]:
    print(f'\n## {r["clip"]} -> {r["next"]}  {r["seconds"]}秒  stuckAt={r["stuckAt"]} planned={r["planned"]} '
          f'ready={r["ready"]} ahead={r.get("ahead")} waits={r.get("waits")} elements={r.get("elements")} '
          f'dropped={r.get("dropped")}/{r.get("total")}')
    print('  marks', r.get('marks'))
    trace = r.get('trace', [])
    for i, x in enumerate(trace):
        if i == 0 or i == len(trace) - 1 or x[3] != trace[i - 1][3] or x[5] != trace[i - 1][5]:
            print('  ', x)
