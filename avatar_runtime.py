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
    span = voiced_span(data, threshold_db, window)
    return span[0] if span else None


def voiced_span(data, threshold_db=VOICED_DB, window=0.01):
    """有声音（全チャンネルのRMSがしきい値以上）の最初と最後の時刻（秒）。無ければNone。"""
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
    voiced = []
    for start in range(0, frames, step):
        chunk = samples[start * channels:min(frames, start + step) * channels]
        if chunk and sum((s / full) ** 2 for s in chunk) / len(chunk) >= limit:
            voiced.append(start)
    if not voiced:
        return None
    return voiced[0] / rate, min(frames, voiced[-1] + step) / rate


SILENT_MARKS = re.compile(r'[\s、。，．,.！？!?…‥・「」『』（）()〜～]')


def spoken_length(text):
    """読み上げで声になる文字の数（句読点・記号・空白は数えない）。"""
    return len(SILENT_MARKS.sub('', text))


def text_anchors(segments, chunks):
    """発話全体を合成した声から、身ぶりの時刻を見積もる。Speech.cpp は文字ごとの時刻を返さないので、
    身ぶり付き区間の最初の文字を、その文字を含む合成単位の有声区間の中で、文字数の割合の位置に置く。

    segments: [{'text': str, 'gesture': str|None}]
    chunks: [(合成した文, wav bytes)]。文をつなぐと segments の文をつないだものと同じ。
    時刻が求まらない身ぶり（声になる文字が無い・無音）は省略する。
    """
    places, offset, before = [], 0.0, 0
    for text, data in chunks:
        count = spoken_length(text)
        places.append((before, count, offset, voiced_span(data)))
        offset += wav_duration(data)
        before += count
    anchors, position = [], 0
    for segment in segments:
        count = spoken_length(segment['text'])
        if segment['gesture'] and count:
            for start, length, at, span in places:
                if start <= position < start + length and span:
                    time = at + span[0] + (span[1] - span[0]) * (position - start) / length
                    anchors.append({'gesture': segment['gesture'], 'anchor': round(time, 4)})
                    break
        position += count
    return anchors
