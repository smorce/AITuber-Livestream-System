"""TVの映像の乱れの記録（.runtime/video-diagnostics.jsonl）。

再生権を持つTVが WebSocket で送る video_diag を、決まった項目と型だけに絞って1行ずつ追記する。
文章・音声・パスは受け取らない（動画は素材のファイル名だけ）。書けなくても再生には影響させない。
"""
import json
import logging
import math
import os
import re

log = logging.getLogger('aituber')

KINDS = {'start', 'end', 'stall', 'seek', 'switch', 'gap', 'frameLag'}
ANOMALIES = KINDS - {'start', 'end'}
LIMIT = 5 * 1024 * 1024
RUN = re.compile(r'[A-Za-z0-9_-]{1,64}')
REASONS = {'ended', 'failed', 'cancelled'}
MAX_CLIPS = 64
# 異常の行に添えてよい数値（秒・速さ）と個数（コマ数・再生器の状態・waiting の回数・再生器の数）、真偽・動画名。
NUMBERS = {'stuckAt', 'current', 'planned', 'mediaTime', 'rate', 'ahead'}
COUNTS = {'dropped', 'total', 'ready', 'network', 'waits', 'elements'}
FLAGS = {'stalled', 'paused'}
# 止まりの記録に添える、止まる前の様子（数値の行の並び）。キー: (1行の数, 最大の行数)。
ROWS = {'trace': (6, 256), 'marks': (3, 64)}


def _number(value, high):
    return type(value) in (int, float) and math.isfinite(value) and 0 <= value <= high


def _rows(value, width, most):
    return (isinstance(value, list) and len(value) <= most
            and all(isinstance(r, list) and len(r) == width and all(_signed(x) for x in r) for r in value))


def _signed(value):
    return type(value) in (int, float) and math.isfinite(value) and abs(value) <= 86400


def row(event, clips):
    """受け取った video_diag を記録する1行にする。型・大きさ・動画名が合わなければ None。"""
    kind, run, at = event.get('kind'), event.get('run'), event.get('at')
    if kind not in KINDS or not isinstance(run, str) or not RUN.fullmatch(run) or type(at) is not int or not 0 < at < 10**13:
        return None
    out = {'at': at, 'kind': kind, 'run': run}
    rest = {k: v for k, v in event.items() if k not in ('type', 'at', 'kind', 'run')}
    if kind == 'start':
        names = rest.pop('clips', None)
        if not isinstance(names, list) or len(names) > MAX_CLIPS or not all(isinstance(n, str) and n in clips for n in names):
            return None
        out['clips'] = names
    elif kind == 'end':
        if 'reason' in rest:
            if rest['reason'] not in REASONS:
                return None
            out['reason'] = rest.pop('reason')
    else:
        clip, seconds = rest.pop('clip', None), rest.pop('seconds', None)
        if (clip is not None and clip not in clips) or not _number(seconds, 3600):
            return None
        out.update(clip=clip, seconds=seconds)
        for key, value in rest.items():
            ok = (key in NUMBERS and _number(value, 86400) or key in COUNTS and type(value) is int and 0 <= value < 10**9
                  or key in FLAGS and type(value) is bool or key == 'next' and value in clips
                  or key in ROWS and _rows(value, *ROWS[key]))
            if not ok:
                return None
            out[key] = value
        rest = {}
    return None if rest else out


def append(path, data, limit=LIMIT):
    """1行追記する。limit バイトを超えるなら、今のファイルを .1 に回してから書く（世代は1つ）。

    改行はテキストモードで書いていた頃と同じ OS の改行（Windows は CRLF）。書けたら True。
    """
    line_bytes = (json.dumps(data, ensure_ascii=False, separators=(',', ':')) + os.linesep).encode('utf-8')
    try:
        try:
            size = os.stat(path).st_size
        except FileNotFoundError:
            size = None
        if size is not None and size + len(line_bytes) > limit:
            os.replace(path, os.fspath(path) + '.1')
        with open(path, 'ab') as f:
            f.write(line_bytes)
        return True
    except OSError as error:
        log.warning('Video diagnostics write failed: %s', error)
        return False
