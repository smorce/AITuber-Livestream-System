"""第3段階のモーラと録画の突き合わせ。リポジトリ直下で -m tools.lipsync_compare.mora_score を実行。"""
import csv
import json
from pathlib import Path
import sys

import numpy as np

# 作り置きWAVのスペクトログラムから読んだ発音開始の目安。0始まりのモーラ番号と秒。
# 休止直後だけに偏らないよう、途中の音色変化と弱い音を含める。
ONSETS = {
    0: {0: .16, 1: .40, 2: .53, 3: 1.53, 6: 2.26, 9: 2.61},
    1: {0: .16, 1: .32, 4: 1.35, 5: 1.53, 6: 1.61, 7: 1.70, 8: 2.26, 9: 2.49},
    2: {0: .15, 1: .61, 2: .90, 3: 1.10, 4: 2.10, 7: 2.51, 10: 3.02, 11: 3.14, 14: 3.44},
    3: {0: .13, 1: .70, 2: .86, 3: 1.03, 4: 2.03, 5: 2.16, 6: 2.30, 7: 2.44},
    6: {0: .14, 1: .31, 2: .41, 3: .54, 4: .64, 5: 1.40, 6: 1.65, 7: 1.77, 8: 2.64},
    9: {0: .13, 1: .61, 3: 2.10, 4: 2.26, 5: 3.15, 6: 3.28, 7: 3.38, 8: 3.51, 9: 3.63},
}

# 第4段階で新しい推定を見る前に波形・スペクトログラムから追加した境界。
EXTRA_ONSETS = {
    3: {10: 2.72, 11: 2.81, 12: 2.94, 16: 3.41, 17: 3.54, 19: 3.76},
    4: {0: .15, 1: .33, 2: 1.18, 3: 1.32, 4: 1.85, 12: 3.60, 15: 3.90},
    5: {0: .14, 2: .67, 5: 1.78, 6: 2.10, 7: 2.21, 12: 3.51, 14: 3.73, 15: 3.86, 19: 4.20, 22: 4.59},
    7: {0: .12, 1: .30, 2: .43, 3: .60, 5: 1.56, 7: 2.26, 10: 2.85, 15: 4.19, 17: 4.39, 19: 4.71},
    8: {0: .13, 1: .82, 2: .91, 3: 1.16, 4: 1.23, 6: 1.54, 7: 2.26, 9: 2.51, 10: 2.69, 11: 3.51},
    10: {0: .15, 2: .47, 4: .72, 6: .90, 7: 3.13, 9: 3.43},
    11: {0: .13, 1: .31, 2: .41, 3: .50, 4: 1.22, 10: 2.40, 11: 2.50, 12: 2.61, 15: 3.60, 17: 3.76, 19: 4.02, 20: 4.25, 21: 4.44, 23: 4.86},
}


def shape(width, height):
    # 480画素のロゼ専用。大きい開き、狭い口、横長の順に分類する。
    if not height:
        return 'closed'
    if height >= 18:
        return 'a'
    if width <= 19:
        return 'u'
    if height <= 11:
        return 'i'
    return 'e' if width >= 24 else 'o'


def score(frames, marks):
    zero = np.flatnonzero(frames[:, 5] > 100)[0] + 72
    correct = vowels = shut = lips = 0
    for phone, start, end, *_ in marks:
        if phone in ('cl', 'N'):
            continue
        center = zero + round((start+end)*30)
        correct += int(shape(frames[center, 10], frames[center, 1]) == phone[-1])
        vowels += 1
        if phone.startswith(('m', 'p', 'b')):
            at = zero + round(start*60)
            shut += int(np.any(frames[at-2:at, 1] == 0))
            lips += 1
    return correct, vowels, shut, lips


# 文とスペクトログラムから選んだ母音核の概算位置（百分の一秒）。推定境界を使わない副指標。
NUCLEI = {
    0: [(36, 'o'), (46, 'e'), (60, 'e'), (162, 'o'), (191, 'a')],
    1: [(23, 'u'), (38, 'u'), (143, 'a'), (157, 'a'), (182, 'i'), (236, 'a'), (254, 'a')],
    2: [(20, 'a'), (83, 'a'), (102, 'i'), (121, 'o'), (231, 'u'), (360, 'e')],
    3: [(17, 'e'), (73, 'e'), (111, 'i'), (208, 'o'), (222, 'u'), (234, 'a'), (248, 'a')],
    6: [(24, 'a'), (37, 'u'), (48, 'o'), (59, 'o'), (74, 'e'), (171, 'a'), (187, 'i')],
    9: [(17, 'a'), (86, 'a'), (236, 'o'), (318, 'a'), (333, 'i'), (343, 'a'), (357, 'o'), (378, 'e')],
}


def manual_score(frames, points):
    zero = np.flatnonzero(frames[:, 5] > 100)[0] + 72
    hits = 0
    for time, vowel in points:
        row = frames[zero + round(time*.6)]
        hits += int(shape(row[10], row[1]) == vowel)
    return hits, len(points)


def evaluate(folder, metrics):
    from mora import align
    clips = json.loads((folder/'index.json').read_text(encoding='utf8'))['videos']
    audio = folder.parent.parent/'audio'
    sources = {json.loads(p.read_text(encoding='utf8'))['text']: p.with_suffix('.wav')
               for p in audio.glob('*.json')}
    refs, rows, errors = {}, [], []
    for clip in sorted(clips, key=lambda c: c['file']):
        index = clip['preset']
        if index not in refs:
            text = clip['text']
            refs[index] = align(text, sources[text].read_bytes())
            for i, start in (ONSETS.get(index, {}) | EXTRA_ONSETS.get(index, {})).items():
                phone, t, *_ = refs[index][i]
                errors.append((index, i, phone, start, t, round((t-start)*1000)))
        name = Path(clip['file']).stem
        data = np.loadtxt(metrics/(name+'.csv'), delimiter=',')
        rows.append((name, *score(data, refs[index]), *manual_score(data, NUCLEI.get(index, []))))
    for name, header, values in [('scores', 'name,hits,vowels,shut,lips,manual_hits,manual_count', rows),
                                 ('onsets', 'preset,index,phone,manual,estimate,error_ms', errors)]:
        with (metrics/(name+'.csv')).open('w', encoding='utf8', newline='') as f:
            writer = csv.writer(f)
            writer.writerow(header.split(','))
            writer.writerows(values)


if __name__ == '__main__':
    evaluate(Path(sys.argv[1]), Path(sys.argv[2]))
