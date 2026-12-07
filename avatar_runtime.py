"""静止画アバター用の返答区間・身ぶり時刻の処理（realtime_anime_avatar_spec.md 5章・6.1）。"""
from array import array
import io
import re
import sys
import wave

TAG = re.compile(r'\[([a-z_]{1,20})\]')
MAX_GESTURES = 2
VOICED_DB = -42.0


class GestureTagFilter:
    """LLMの返答ストリームから `[deny]` 形式の身ぶりタグを除き、区間に分ける。

    タグは区間の冒頭を示す。表示・読み上げにはタグを含めない。
    登録外の英小文字タグは捨て、それ以外の角括弧は本文として残す。
    """

    def __init__(self, gestures):
        self.gestures = set(gestures)
        self.pending = ''
        self.text = ''
        self.gesture = None
        self.used = 0
        self.done = []

    def _close(self):
        if self.text.strip():
            self.done.append({'text': self.text, 'gesture': self.gesture})
        elif self.gesture:
            self.used -= 1
        self.text, self.gesture = '', None

    def _tag(self, name):
        if name not in self.gestures:
            return
        self._close()
        if self.used < MAX_GESTURES:
            self.gesture = name
            self.used += 1

    def feed(self, delta):
        shown = []
        for ch in delta:
            if not self.pending:
                if ch == '[':
                    self.pending = ch
                else:
                    self.text += ch
                    shown.append(ch)
                continue
            self.pending += ch
            match = TAG.fullmatch(self.pending)
            if match:
                self.pending = ''
                self._tag(match.group(1))
            elif not TAG.fullmatch(self.pending + ']'):
                literal, self.pending = self.pending, ''
                # 閉じなかった '[' の後ろに新しい '[' が来た場合は、そこから判定し直す。
                rest = ''
                if literal.endswith('[') and len(literal) > 1:
                    literal, rest = literal[:-1], '['
                self.text += literal
                shown.append(literal)
                self.pending = rest
        return ''.join(shown)

    def finish(self):
        literal, self.pending = self.pending, ''
        self.text += literal
        self._close()
        return literal

    def segments(self):
        return list(self.done)


def _read(data):
    with wave.open(io.BytesIO(data), 'rb') as w:
        channels, width, rate, frames = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(frames)
    return channels, width, rate, frames, raw


def wav_duration(data):
    _, _, rate, frames, _ = _read(data)
    return frames / rate


def voiced_onset(data, threshold_db=VOICED_DB, window=0.01):
    """最初に有声音（全チャンネルのRMSがしきい値以上）となる時刻（秒）。無ければNone。"""
    channels, width, rate, frames, raw = _read(data)
    codes = {2: 'h', 4: 'i'}
    if width not in codes:
        raise ValueError(f'Unsupported WAV sample width: {width}')
    samples = array(codes[width], raw)
    if sys.byteorder == 'big':
        samples.byteswap()
    full = float(2 ** (8 * width - 1))
    limit = (10 ** (threshold_db / 20)) ** 2
    step = max(1, round(rate * window))
    for start in range(0, frames, step):
        chunk = samples[start * channels:min(frames, start + step) * channels]
        if chunk and sum((s / full) ** 2 for s in chunk) / len(chunk) >= limit:
            return start / rate
    return None


def gesture_anchors(segments):
    """区間ごとに合成したWAV列から、身ぶり付き区間の最初の有声音の時刻を連結後の時間軸で返す。

    segments: [{'gesture': str|None, 'chunks': [wav bytes, ...]}]
    時刻が求まらない身ぶりは省略する（仕様6.1-3）。
    """
    anchors, offset = [], 0.0
    for segment in segments:
        local = 0.0
        found = None
        for chunk in segment['chunks']:
            if segment['gesture'] and found is None:
                onset = voiced_onset(chunk)
                if onset is not None:
                    found = offset + local + onset
            local += wav_duration(chunk)
        if found is not None:
            anchors.append({'gesture': segment['gesture'], 'anchor': round(found, 4)})
        offset += local
    return anchors
