"""ゲームバーの保存済み録画と、同じ身ぶりの再生結果を照合する。"""
import argparse
import asyncio
from collections import defaultdict
from datetime import datetime
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import time


ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / '.runtime'
CAPTURES = Path.home() / 'Videos' / 'Captures'
PATTERN = 'ブラウン管TV 配信プラットフォーム - Google Chrome *.mp4'
CACHE = 'gamebar-windows.json'
LOG = 'video-diagnostics.jsonl'


def window(name, info):
    # この環境ではファイル名が録画操作時刻、MP4の作成時刻が保存終了付近。
    # 動画の冒頭に操作前の数秒が含まれる場合があるので境界は比較から外す。
    tags = info.get('tags', {})
    stamp = re.search(r'(\d{4}-\d\d-\d\d \d\d-\d\d-\d\d)\.mp4$', name)
    if not stamp or tags.get('artist') != 'Microsoft Game DVR':
        return None
    start = round(datetime.strptime(stamp[1], '%Y-%m-%d %H-%M-%S').timestamp()*1000)
    end = round(datetime.fromisoformat(tags['creation_time']).timestamp()*1000)
    length = round(float(info['duration'])*1000)
    if length <= 0 or end < start or abs(end-start-length) > 10000:
        raise ValueError('Inconsistent recording timestamps')
    return dict(start=start, end=end, duration=length)


def cached(runtime):
    try:
        return json.loads((runtime / CACHE).read_text(encoding='utf-8'))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def scan(folder, runtime, seen=None):
    # 完成した録画のメタデータだけを取得。元の録画を移動しても照合できる。
    data = cached(runtime)
    pending = 0
    changed = False
    present = {}
    for path in folder.glob(PATTERN):
        try:
            stat = path.stat()
            key = f'{stat.st_mtime_ns}-{stat.st_size}'
            if key in data:
                continue
            present[key] = (seen or {}).get(key, 0)
            # 書き込み中のファイルには毎回 ffprobe を起動しない。
            if seen is not None and (key not in seen or present[key] > time.monotonic()):
                continue
            present[key] = time.monotonic() + 60
            raw = subprocess.check_output(
                ['ffprobe', '-v', 'error', '-show_entries', 'format=duration:format_tags=artist,creation_time',
                 '-of', 'json', str(path)], stderr=subprocess.DEVNULL, timeout=5,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            interval = window(path.name, json.loads(raw)['format'])
            if interval:
                data[key] = interval
                changed = True
        except (OSError, ValueError, KeyError, OverflowError, subprocess.SubprocessError):
            pending += 1
    if seen is not None:
        seen.clear()
        seen.update(present)
    if changed:
        runtime.mkdir(exist_ok=True, parents=True)
        tmp = runtime / f'{CACHE}.{os.getpid()}.tmp'
        tmp.write_text(json.dumps(data), encoding='utf-8')
        tmp.replace(runtime / CACHE)
    return list(data.values()), pending


async def watch(folder=CAPTURES, runtime=RUNTIME):
    # 描画・音声とは別のスレッドで低頻度に確認。失敗しても配信は続ける。
    seen = {}
    while True:
        await asyncio.sleep(4)
        try:
            await asyncio.to_thread(scan, folder, runtime, seen)
        except Exception:
            logging.getLogger('aituber').warning('Game Bar metadata scan failed', exc_info=True)


def classify(start, end, windows):
    boundary = False
    for w in windows:
        a, b, d = w['start'], w['end'], w['duration']
        if start >= max(a, b-d)+1000 and end <= b-1000:
            return '録画中'
        if end >= min(a, b-d)-1000 and start <= b+1000:
            boundary = True
    return '境界' if boundary else '録画記録なし'


def rows(runtime):
    for path in (runtime / (LOG+'.1'), runtime / LOG):
        if not path.exists():
            continue
        with path.open(encoding='utf-8') as f:
            for line in f:
                try:
                    yield json.loads(line)
                except json.JSONDecodeError:
                    continue


def report(events, windows):
    runs = {}
    totals = defaultdict(lambda: [0, 0, 0, 0.0])
    for e in sorted(events, key=lambda row: row['at']):
        run, kind, at = e['run'], e['kind'], e['at']
        if kind == 'start':
            runs[run] = (at, ' / '.join(e['clips']), [])
        elif kind == 'end' and run in runs:
            start, clips, stops = runs.pop(run)
            if e.get('reason') != 'ended' or not clips:
                continue
            group = classify(start, at, windows)
            t = totals[clips, group]
            t[0] += 1
            t[1] += int(bool(stops))
            t[2] += len(stops)
            t[3] += sum(stops)
        elif kind != 'end':
            sec = e.get('seconds', 0)
            begin = at-round(sec*1000) if kind in ('stall', 'gap') else at
            if kind == 'stall' and run in runs:
                runs[run][2].append(sec)
            when = datetime.fromtimestamp(at/1000).isoformat(timespec='milliseconds')
            print(when, classify(begin, at, windows), kind, e.get('clip', ''), f'{sec:.3f}秒')
    print('同じ動画順の完了分のみ集計（停止は stall のみ。ほかの警告は重複計上しません）')
    for (clips, group), (n, affected, count, seconds) in sorted(totals.items()):
        print(f'{group}  停止あり {affected}/{n} 回  停止 {count} 件 計 {seconds:.3f} 秒  {clips}')
    if not totals:
        print('比較できる再生記録がありません。')
    if runs:
        print(f'未完了 {len(runs)} 件')
    return totals


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--captures', type=Path, default=CAPTURES)
    args = parser.parse_args()
    windows, pending = scan(args.captures, RUNTIME)
    print(f'Game DVR 録画 {len(windows)} 件  未確定 {pending} 件')
    if pending or not args.captures.is_dir():
        print('保存中・未取得の録画があり得ます。録画記録なしの判定は暫定です。')
    report(rows(RUNTIME), windows)
