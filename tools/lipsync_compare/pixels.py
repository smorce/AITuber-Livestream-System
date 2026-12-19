"""ロゼの比較録画専用。各行が映像の1コマ。"""
import csv
import json
from pathlib import Path
import subprocess
import sys

import cv2
import numpy as np


def runs(mask):
    edges = np.diff(np.r_[0, np.asarray(mask, int), 0])
    return list(zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)))


def lag(audio, area):
    scores = []
    for k in range(-18, 19):
        x = audio[max(0, -k):len(audio)-max(0, k)]
        y = area[max(0, k):len(area)-max(0, -k)]
        if len(x) >= 30 and np.ptp(x) and np.ptp(y):
            scores.append((k, float(np.corrcoef(x, y)[0, 1])))
    return max(scores, key=lambda pair: pair[1], default=None)


def mouth(g):
    # 鼻・顎の輪郭や窓の端にかかった連結成分を除く
    mask = (g[164:254, 180:300] < 225).astype(np.uint8)
    stats = cv2.connectedComponentsWithStats(mask)[2][1:]
    candidates = [(int(a), int(h), x+w/2+180, y+h/2+164, int(w))
                  for x, y, w, h, a in stats
                  if 9 <= w <= 34 and 4 <= h <= 26 and a >= 38
                  and 0 < x < 120-w and 0 < y < 90-h and y+h/2 >= 19]
    return max(candidates, default=(0, 0, 0, 0, 0))


def nose_offset(g, x, y):
    # 鼻の短い縦線を探す。閉じ口・検出不能は欠測。
    if y:
        top = int(y)-30
        rows, cols = np.where(g[top:int(y)-12, 225:247] < 210)
        if len(rows):
            return x-225-cols.mean()-.5, y-top-rows.mean()-.5
    return np.nan, np.nan


def frames(path):
    pcm = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', str(path),
                                   '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'])
    v = cv2.VideoCapture(str(path))
    if v.get(cv2.CAP_PROP_FPS) != 60:
        raise ValueError('Expected 60 fps')
    rows = []
    prev = None
    while True:
        ok, frame = v.read()
        if not ok:
            break
        g = frame[:, :, 1]
        # 口を含まない左右の髪・肩でフレーム差を測る
        body = np.hstack([g[:440:2, :160:2], g[:440:2, 320::2]])
        diff = 0 if prev is None else cv2.absdiff(body, prev).mean()
        prev = body
        a, h, x, y, width = mouth(g)
        rows.append((a, h, x, y, diff, g[490:520, 450:].mean(), *nose_offset(g, x, y), width))
    v.release()
    samples = np.frombuffer(pcm, '<f4')
    audio = np.zeros(len(rows)*800)
    audio[:len(samples)] = samples[:len(audio)]
    db = 10*np.log10(1e-10 + (audio.reshape(-1, 800)**2).mean(axis=1))
    # 本番の母音推定器を録音に再適用する。正解ラベルではない。
    script = """
    const {vowelOf}=require('./web/avatar-core.js');
    const buf=require('fs').readFileSync(0);
    const x=new Float32Array(buf.buffer,buf.byteOffset,buf.length/4);
    for(let i=400;i<x.length;i+=800)
      process.stdout.write(vowelOf(x.subarray(Math.max(0,i-960),i+960),48000));
    """
    labels = subprocess.check_output(['node', '-e', script], input=audio.astype('<f4').tobytes(),
                                     cwd=Path(__file__).resolve().parents[2]).decode()
    vowel = ['aiueo'.index(c)+1 for c in labels]
    values = np.array(rows)
    return np.column_stack((values[:, :6], db, vowel, values[:, 6:]))


def ms(n):
    return round(n*1000/60)


def steady_ms(heights, widths):
    """縦横とも範囲が2画素以内に収まる最長の連続開口。"""
    longest = 0
    for i, h in enumerate(heights):
        if not h:
            continue
        lo = hi = h
        left = right = widths[i]
        for j in range(i, len(heights)):
            lo, hi = min(lo, heights[j]), max(hi, heights[j])
            left, right = min(left, widths[j]), max(right, widths[j])
            if not heights[j] or hi-lo > 2 or right-left > 2:
                break
            longest = max(longest, j-i+1)
    return ms(longest)


def analyze(data):
    area, body, flash, db = data.T[[0, 4, 5, 6]]
    first, last = runs(flash > 100)
    window = slice(first[1]+15, last[0]-15)
    a, z, b = area[window], db[window], body[window]
    i, j = np.flatnonzero(z > -40)[[0, -1]]
    left, right = np.flatnonzero(a)[[0, -1]]
    mid = (i+j)//2
    start, end = max(i-15, 0), j+16
    env = np.clip(z, -50, -12)
    k, corr = lag(env[start:end], a[start:end])

    def local(lo, hi):
        result = lag(env[lo:hi], a[lo:hi])
        return ms(result[0]) if result else None

    def longest(mask):
        return ms(max((v-u for u, v in runs(mask)), default=0))

    still = [(u, v) for u, v in runs(b[i:j+1] < .03) if v-u >= 9]
    return dict(lag=ms(k), r=round(corr, 3), early=local(start, mid), late=local(mid, end),
                start=ms(left-i), end=ms(right-j),
                quiet=sum((z < -50) & (a > 0)), miss=sum((z > -25) & (a == 0)),
                loud=sum(z > -25), narrow=sum((z > -25) & (a >= 160) & (a <= 240)),
                open_ms=longest(a > 0), flat=longest((a >= 160) & (a <= 240)),
                blips=sum(v-u <= 3 for u, v in runs(a[left:right+1] == 0)),
                still=sum(v-u for u, v in still),
                moving=sum(np.ptp(a[i+u:i+v]) >= 100 for u, v in still),
                jumps=sum(b[i:j+1] > 8))



def extract(folder, out):
    out.mkdir(exist_ok=True)
    videos = json.loads((folder/'index.json').read_text(encoding='utf8'))['videos']
    summary = []
    for item in videos:
        path = folder/item['file']
        data = frames(path).round(4)
        np.savetxt(out/(path.stem+'.csv'), data, delimiter=',',
                   header='area,height,x,y,body,flash,db,vowel,dx,dy,width', fmt='%.4f')
        summary.append(dict(name=path.stem, stalls=item['stalls'], seeks=item['seeks'],
                            steady=steady_ms(data[:, 1], data[:, 10]), **analyze(data)))
    with (out/'summary.csv').open('w', newline='', encoding='utf8') as f:
        writer = csv.DictWriter(f, fieldnames=summary[0])
        writer.writeheader()
        writer.writerows(summary)


if __name__ == '__main__':
    extract(Path(sys.argv[1]), Path(sys.argv[2]))
