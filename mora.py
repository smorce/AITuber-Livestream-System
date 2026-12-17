"""日本語の読みを合成済みの発話に割り当てる。時刻はWAV先頭からの秒。"""
from functools import lru_cache
import io
import wave

import numpy as np
import pyopenjtalk


@lru_cache(maxsize=256)
def read_moras(text):
    # g2pの音素列なら拗音・助詞・数字の読みと無声化した母音も得られる。
    result = []
    consonant = ''
    for phone in pyopenjtalk.g2p(text).split():
        if phone == 'pau':
            if result and result[-1] != '|':
                result.append('|')
        elif phone in ('N', 'cl'):
            result.append(phone)
        elif phone.lower() in ('a', 'i', 'u', 'e', 'o'):
            result.append(consonant + phone.lower())
            consonant = ''
        else:
            consonant = phone
    return result[:-1] if result and result[-1] == '|' else result


def pauses_at(phones):
    return {i-phones[:i].count('|') for i, p in enumerate(phones) if p == '|'}


def plan(chunks):
    """合成単位ごとに合わせ、説明できない長い休止があれば発話全体を音声方式へ戻す。"""
    if not chunks:
        read_moras("あ")
        return []
    offset = 0
    result = []
    for text, data in chunks:
        marks = align(text, data)
        if not marks:
            return []
        pauses = pauses_at(read_moras(text))
        for i, (phone, start, end) in enumerate(marks):
            if i and i not in pauses and start-marks[i-1][2] > .40:
                return []
            result.append([phone, float(start+offset), float(end+offset)])
        with wave.open(io.BytesIO(data)) as w:
            offset += w.getnframes()/w.getframerate()
    return result


def align(text, wav):
    try:
        with wave.open(io.BytesIO(wav)) as w:
            if w.getsampwidth() != 2 or w.getframerate() < 8000:
                return []
            step = round(w.getframerate() / 100)
            x = np.frombuffer(w.readframes(w.getnframes()), '<i2')
            x = x.reshape(-1, w.getnchannels()).mean(axis=1) / 32768
            dt = step / w.getframerate()
    except (wave.Error, EOFError, ValueError):
        return []
    blocks = x[:len(x)//step*step].reshape(-1, step)
    db = 10*np.log10(1e-10 + (blocks**2).mean(axis=1))
    active = np.flatnonzero(db > -40)
    phones = read_moras(text)
    units = [p for p in phones if p != '|']
    n, count = len(units), len(active)
    if not n or n > 180 or not 4*n <= count <= 40*n:
        return []

    # 有音だけの時間軸で動的計画法。切れ目の候補を音量の谷・音色の変化・休止で優遇する。
    pauses = pauses_at(phones)
    spectrum = np.abs(np.fft.rfft(blocks[active] * np.hanning(step)))[:, :45]
    spectrum /= np.maximum(np.linalg.norm(spectrum, axis=1, keepdims=True), 1e-8)
    change = 1-(spectrum[1:]*spectrum[:-1]).sum(axis=1)
    gaps = np.diff(active)-1
    valley = np.clip((-np.minimum(db[active[:-1]], db[active[1:]])-17)/18, 0, 1)
    reward = np.r_[0, .7*change + .55*valley + np.minimum(1, gaps/6), 0]
    pause = np.r_[0, np.minimum(1, gaps/20), 0]
    # 促音は無音部分そのものになる場合があり、長音は直前の母音を保つ。
    weights = np.array([.27 if p == 'cl' else .65 if p == 'N' else 1 for p in units])
    durations = weights * count / weights.sum()
    costs = np.full(count+1, np.inf)
    costs[0] = 0
    back = []
    lengths = np.arange(1, min(60, count)+1)
    starts = np.arange(count+1)[:, None] - lengths
    for i, duration in enumerate(durations):
        base = costs-reward-(4*pause if i in pauses else 0)
        candidates = base[starts]+1.5*(lengths/duration-1)**2
        candidates[starts < 0] = np.inf
        if units[i] != 'cl':
            candidates[:, :3] = np.inf
        best = candidates.argmin(axis=1)
        costs = candidates[np.arange(count+1), best]
        back.append(lengths[best])
    if not np.isfinite(costs[-1]):
        return []
    end = count
    marks = []
    for i in reversed(range(n)):
        start = end-int(back[i][end])
        marks.append([units[i], round(active[start]*dt, 4), round((active[end-1]+1)*dt, 4)])
        end = start
    return marks[::-1]
