"""日本語の読みを合成済みの発話に割り当てる。時刻はWAV先頭からの秒。"""
from functools import lru_cache
import io
import wave

import numpy as np
import pyopenjtalk


@lru_cache(maxsize=256)
def reading(text):
    words = pyopenjtalk.run_frontend(text)
    mapping = pyopenjtalk.make_phoneme_mapping(words)
    return [p for word in mapping for p in word['phonemes']], phrases(words)


def read_moras(text):
    # g2pの音素列なら拗音・助詞・数字の読みと無声化した母音も得られる。
    result = []
    consonant = ''
    for phone in reading(text)[0]:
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
    """合成単位ごとに合わせ、確信度を保ったまま連結する。"""
    if not chunks:
        read_moras("あ")
        return []
    offset = 0
    result = []
    for text, data in chunks:
        marks = align(text, data)
        try:
            with wave.open(io.BytesIO(data)) as w:
                duration = w.getnframes()/w.getframerate()
        except (wave.Error, EOFError, ValueError):
            return []
        # 時間が分かる場合は、この合成単位だけ音声方式に任せる。
        for phone, start, end, confidence in marks or [('half', 0, duration, 0)]:
            result.append([phone, float(start+offset), float(end+offset), confidence])
        offset += duration
    return result if any(m[3] >= .4 for m in result) else []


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
    # 語末の促音は有音を消費せず、最後の母音の後の無音を閉鎖に使う。
    final_cl = bool(units and units[-1] == 'cl')
    if final_cl:
        units.pop()
    n, count = len(units), len(active)
    if not n or n > 180 or not 4*n <= count <= 40*n:
        return []

    marks = viterbi(text, units, pauses_at(phones), blocks, active, db, dt)
    if marks and final_cl:
        start = marks[-1][2]
        end = round(len(blocks)*dt, 4)
        if end > start:
            marks.append(['cl', start, end, 1.0])
    return marks


# 第3段階で手選択した母音核40点。30ms窓で333Hzごとに帯域パワーを求め、平均を引いたdB。
VOWELS = np.array(
    [
        [-6.3, 4.5, 14.7, 11.1, 9.9, 5.8, 2.5, -5.7, -10.1, -12.8, -12, -1.4],
        [-18.8, 12.7, 2.5, 5.4, -8.1, -8.4, -4.1, -7.9, -0.1, 8.7, 6.8, 11.1],
        [-18.2, 12.7, 14.7, 10, 7.8, 6.8, 3.8, -7, -14.4, -8.5, -6.5, -1.2],
        [-10, 5.8, 11.4, -3.7, -8.6, -3.4, 0.6, 1.1, -0.2, 1.2, 0.4, 5.5],
        [3.8, 20.4, 29.3, 18, 9.5, -1.7, -10.7, -12.2, -18, -17.8, -14.6, -6.1],
    ]
)


def emissions(features):
    distance = ((features[:, None, :] - VOWELS) ** 2).mean(axis=2)
    weights = np.exp(-distance / 80)
    return weights / weights.sum(axis=1, keepdims=True)


def phrases(words):
    starts = set()
    pos = 0
    previous = None
    for word in words:
        if word['chain_flag'] == 0 and word['mora_size'] and previous != '名詞':
            starts.add(pos)
        pos += word['mora_size']
        previous = word['pos']
    return starts


def viterbi(text, units, pauses, blocks, active, db, dt):
    # 有音の10msを観測とする左から右の明示的継続長HMM。休止長は遷移で評価する。
    step = blocks.shape[1]
    windows = np.lib.stride_tricks.sliding_window_view(np.pad(blocks.ravel(), step), 3 * step)[::step][
        active
    ]
    windows *= np.hanning(step * 3)
    power = abs(np.fft.rfft(windows)[:, 1:121]) ** 2
    bands = 10 * np.log10(1e-9 + power.reshape(len(active), 12, 10).sum(axis=2))
    prob = emissions(bands - bands.mean(axis=1, keepdims=True))
    amplitude = np.sqrt(power)
    amplitude /= np.maximum(np.linalg.norm(amplitude, axis=1, keepdims=True), 1e-8)
    # 長い摩擦雑音のうち音節前の60msを残す
    noisy = power.sum(1) / (1e-9 + (windows**2).sum(1) * 1.5 * step) < 0.3
    keep = np.ones(len(active), bool)
    edges = np.diff(np.r_[0, noisy, 0])
    for left, right in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)):
        if right - left > 20 and np.mean(db[active[left:right]]) < -28:
            keep[left : right - 6] = False
    active, prob, amplitude, noisy = (
        active[keep],
        prob[keep],
        amplitude[keep],
        noisy[keep].astype(float),
    )
    change = 1 - (amplitude[1:] * amplitude[:-1]).sum(axis=1)
    level = db[active]
    strength = np.clip((level + 37) / 17, 0, 1)
    gap = np.r_[0, np.diff(active) - 1, 0]
    pause = np.clip((gap - 14) / 20, 0, 1)
    valley = np.clip((-np.minimum(level[:-1], level[1:]) - 17) / 18, 0, 1)
    reward = np.r_[0, 1.1 * change + 0.65 * valley, 0] + np.minimum(1, gap / 5)
    onset = np.r_[np.maximum(0, noisy - np.r_[0, noisy[:-1]]), 0]
    accents = reading(text)[1]
    weights = [(0.3 if p == 'cl' else 0.64 if p == 'N' else 0.9 if len(p) == 1 else 1) for p in units]
    clock = np.r_[0, np.cumsum(0.42 + 0.58 * strength)]
    rate = clock[-1] / sum(weights)
    count = len(active)
    costs = np.full(count + 1, np.inf)
    costs[0] = 0
    back = []
    lengths = np.arange(1, min(60, count) + 1)
    starts = np.arange(count + 1)[:, None] - lengths
    span = clock[:, None] - clock[starts]
    voiced = np.r_[0, np.cumsum(strength * (1 - noisy))]
    # 同じ長さの事前分布を共有し、各終端の直前1〜60枠をコピーせずに参照する。
    priors = {w: 0.85 * (span / (rate * w) - 1) ** 2 for w in set(weights)}
    shortfall = np.maximum(0, 3 - voiced[:, None] + voiced[starts])
    excess = np.maximum(0, lengths - 16) ** 2 * 0.07
    padded = np.full(count + len(lengths), np.inf)
    history = np.lib.stride_tricks.sliding_window_view(padded, len(lengths))[:, ::-1]
    for i, phone in enumerate(units):
        # 強い母音ほど手本との距離を重視し、摩擦音と撥音には別の発音コストを与える。
        if phone in ('N', 'cl'):
            loss = strength * (0.65 if phone == 'cl' else 0.19)
        else:
            loss = -np.log(prob[:, 'aiueo'.index(phone[-1])] + 0.02) * strength * 0.12
        prefix = np.r_[0, np.cumsum(loss)]
        boundary = 45 if i in pauses else 30 if i in accents else 0
        if phone in ('cl', 'N'):
            boundary -= 6
        base = costs - prefix - reward - boundary * pause
        if phone.startswith('j'):
            base -= 2 * np.r_[0, change, 0]
        if phone.startswith(('s', 'z', 'ch', 'ts')):
            base -= 4 * onset
        elif phone.startswith(('k', 't', 'p', 'g', 'b')):
            base -= 2 * np.minimum(gap / 8, 1)
        padded[len(lengths) :] = base[:-1]
        candidates = history + priors[weights[i]]
        if (i + 2 < len(units) and units[i + 1] == 'cl') or phone.startswith(('j', 'ts', 'ch')):
            candidates += excess
        if phone not in ('N', 'cl') and not phone.startswith(('s', 'ts', 'h', 'f')):
            candidates += shortfall
        if phone != 'cl':
            candidates[:, :3] = np.inf
        best = candidates.argmin(axis=1)
        costs = candidates[np.arange(count + 1), best] + prefix
        back.append(lengths[best])
    if not np.isfinite(costs[-1]):
        return []
    marks = []
    end = count
    for i in reversed(range(len(units))):
        start = end - int(back[i][end])
        phone = units[i]
        confidence = 0.85
        if phone not in ('cl', 'N'):
            evidence = prob[start:end, 'aiueo'.index(phone[-1])]
            confidence = min(1.0, 0.32 + 1.6 * float(evidence.mean()))
        if gap[start] >= 40 and i not in pauses and i not in accents:
            confidence *= 0.35
        marks.append(
            [
                phone,
                round(active[start] * dt, 4),
                round((active[end - 1] + 1) * dt, 4),
                round(confidence, 3),
            ]
        )
        end = start
    return marks[::-1]
