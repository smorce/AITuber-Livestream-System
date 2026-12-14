"""静止画アバター用の返答区間・身ぶり時刻の処理（realtime_anime_avatar_spec.md 5章・6.1）。"""
from array import array
import io
import math
import re
import sys
import wave

TAG = re.compile(r'\[([a-z_]{1,20})\]')
MAX_GESTURES = 6
ALT_PREFIX = 'alt_'
MAX_CANDIDATES = 4  # 返答の末尾に書かせる予備の身ぶり（ループで同じ身ぶりが続くときの選択肢）
VOICED_DB = -42.0


class GestureTagFilter:
    """LLMの返答ストリームから `[deny]` 形式の身ぶりタグを除き、区間に分ける。

    タグは区間の冒頭を示す。表示・読み上げにはタグを含めない。
    登録外の英小文字タグは捨て、それ以外の角括弧は本文として残す。
    `[alt_smile]` は区間を切らない予備の身ぶり候補で、時刻を持たず身ぶりの上限にも数えない。
    """

    def __init__(self, gestures):
        self.gestures = set(gestures)
        self.pending = ''
        self._text = []
        self.gesture = None
        self.used = 0
        self.done = []
        self.candidates = []

    def _close(self):
        text = ''.join(self._text)
        if text.strip():
            self.done.append({'text': text, 'gesture': self.gesture})
        elif self.gesture:
            self.used -= 1
        self._text.clear()
        self.gesture = None

    def _tag(self, name):
        if name.startswith(ALT_PREFIX):
            # 予備の候補は登録済みの身ぶりだけ、重複なしで上限まで集める。
            gesture = name[len(ALT_PREFIX):]
            if gesture in self.gestures and gesture not in self.candidates and len(self.candidates) < MAX_CANDIDATES:
                self.candidates.append(gesture)
            return
        if name not in self.gestures:
            return
        self._close()
        if self.used < MAX_GESTURES:
            self.gesture = name
            self.used += 1

    def feed(self, delta):
        if not self.pending and '[' not in delta:
            if delta:
                self._text.append(delta)
            return delta
        shown = []
        start = 0
        while start < len(delta):
            if not self.pending:
                bracket = delta.find('[', start)
                end = len(delta) if bracket == -1 else bracket
                if end > start:
                    shown.append(delta[start:end])
                    self._text.append(shown[-1])
                if bracket == -1:
                    break
                self.pending = '['
                start = bracket + 1
                continue
            ch = delta[start]
            start += 1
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
                self._text.append(literal)
                shown.append(literal)
                self.pending = rest
        return ''.join(shown)

    def finish(self):
        literal, self.pending = self.pending, ''
        self._text.append(literal)
        self._close()
        return literal

    def segments(self):
        segments = [dict(segment) for segment in self.done]
        if segments and self.candidates:
            segments[0]['candidates'] = list(self.candidates)
        return segments


def segment_candidates(segments):
    """区間に付いた予備の身ぶり候補（GestureTagFilter が最初の区間に付ける）。"""
    return next((list(s['candidates']) for s in segments if s.get('candidates')), [])


def _read(data):
    with wave.open(io.BytesIO(data), 'rb') as w:
        channels, width, rate, frames = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(frames)
    return channels, width, rate, frames, raw


def wav_duration(data):
    with wave.open(io.BytesIO(data), 'rb') as w:
        return w.getnframes() / w.getframerate()


def voiced_onset(data, threshold_db=VOICED_DB, window=0.01):
    """最初に有声音（全チャンネルのRMSがしきい値以上）となる時刻（秒）。無ければNone。"""
    span = _voiced_bounds(data, threshold_db, window, onset_only=True)
    return span[0] if span is not None else None


def voiced_span(data, threshold_db=VOICED_DB, window=0.01):
    """有声音（全チャンネルのRMSがしきい値以上）の最初と最後の時刻（秒）。無ければNone。"""
    return _voiced_bounds(data, threshold_db, window, onset_only=False)


def _voiced_bounds(data, threshold_db, window, *, onset_only):
    channels, width, rate, frames, raw = _read(data)
    codes = {2: 'h', 4: 'i'}
    if width not in codes:
        raise ValueError(f'Unsupported WAV sample width: {width}')
    if len(raw) % width:
        raise ValueError('bytes length not a multiple of item size')
    code = codes[width]
    full = float(2 ** (8 * width - 1))
    limit = (10 ** (threshold_db / 20)) ** 2
    step = max(1, round(rate * window))
    stride = channels * width
    step_bytes = step * stride
    frame_bytes = frames * stride
    silent = bytes(min(step_bytes, len(raw), frame_bytes))
    scale = full * full

    def is_voiced(start):
        offset = start * stride
        pcm = raw[offset:min(frame_bytes, offset + step_bytes)]
        if not pcm or (limit > 0 and pcm == silent[:len(pcm)]):
            return False
        # 最上位バイトが 00/FF のサンプルは、正規化した絶対値が 1/128 以下。
        if limit > 2 ** -14 and not pcm[width - 1::width].translate(None, b'\x00\xff'):
            return False
        chunk = array(code, pcm)
        if sys.byteorder == 'big':
            chunk.byteswap()
        energy = math.sumprod(chunk, chunk) / scale / len(chunk)
        # しきい値付近では丸め差を許さず、元の浮動小数点演算と加算順序で比較する。
        # 各二乗・加算・除算の誤差を見込み、加算回数に比例する範囲を再計算する。
        if abs(energy - limit) <= energy * (len(chunk) + 8) * sys.float_info.epsilon:
            energy = sum((s / full) ** 2 for s in chunk) / len(chunk)
        return energy >= limit

    windows = range(0, frames, step)
    first = next((start for start in windows if is_voiced(start)), None)
    if first is None:
        return None
    # 最初の有声窓より後ろだけを逆順に探せば、中間の窓を検査せずに済む。
    last = first
    if not onset_only:
        last = next((start for start in reversed(windows[first // step + 1:]) if is_voiced(start)), first)
    return first / rate, min(frames, last + step) / rate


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
    index = 0
    for segment in segments:
        count = spoken_length(segment['text'])
        if segment['gesture'] and count:
            while index < len(places) and position >= places[index][0] + places[index][1]:
                index += 1
            if index < len(places):
                start, length, at, span = places[index]
                if span:
                    time = at + span[0] + (span[1] - span[0]) * (position - start) / length
                    anchors.append({'gesture': segment['gesture'], 'anchor': round(time, 4)})
        position += count
    # 予定に入らなかった候補だけを最初の身ぶりに付け、再生側が繰り返しを避けるときに選べるようにする。
    scheduled = {a['gesture'] for a in anchors}
    spare = [g for g in segment_candidates(segments) if g not in scheduled]
    if anchors and spare:
        anchors[0]['candidates'] = spare
    return anchors


# 補う身ぶりの既定値（config.toml の [avatar] で変えられる）。
FILL_DEFAULTS = {
    'gesture_fill_min_seconds': 10.0,   # これより短い発話には補わない（短い返答はLLMの選んだままにする）
    'gesture_alt_only_min_seconds': 6.0,  # 予備の候補だけでタグが無い返答は、これより長ければ候補を1つ冒頭に使う
    'gesture_interval_seconds': 5.5,    # 発話の長さをこの秒数で割った数を目標の身ぶり数にする
    'gesture_min_gap_seconds': 3.0,     # 身ぶり同士をこれ以上空ける（1つの動きに2〜3秒かかる）
    # 補うのは感情を決めつけない、説明向きの身ぶりだけ（照れ・驚き・否定などは本文の意味が要るので補わない）。
    'fill_gestures': ['palm_up', 'emphasis', 'hand_chest', 'think'],
}
# 節の書き出しの言葉から選ぶ手がかり。当てはまらなければ fill_gestures を順に使う。
FILL_CUES = {
    'palm_up': re.compile(r'例えば|たとえば|ほら|みたいな|なんて'),
    'emphasis': re.compile(r'大事|ポイント|特に|絶対|一番|何より|しかも|ぜひ'),
    'hand_chest': re.compile(r'私|わたし|あたし|個人的'),
    'think': re.compile(r'うーん|どうかしら|かしら|かもしれ'),
}
CLAUSE_END = re.compile(r'[、。，,！？!?…‥\n」』）)]+\s*')
FILL_TAIL = 6  # 残りがこの文字数（声になる文字）未満の切れ目には付けない


def _clause_breaks(segments):
    """節の切れ目の候補 [(声の文字位置, 区間番号, 区間内の位置)]。区間の頭も候補にする。"""
    breaks, position = [], 0
    for i, segment in enumerate(segments):
        text = segment['text']
        breaks.append((position, i, 0))
        start = 0
        for match in CLAUSE_END.finditer(text):
            end = match.end()
            position += spoken_length(text[start:end])
            if end < len(text):
                breaks.append((position, i, end))
            start = end
        position += spoken_length(text[start:])
    return breaks, position


def fill_gestures(segments, gestures, duration, options=None):
    """長い発話で身ぶりが無い・少ない・同じ・固まっているとき、節の切れ目に身ぶりを補う。

    LLMが書いたタグはそのまま残し、本文も変えない（区間を切れ目で分けて身ぶりを付けるだけ）。
    duration は合成した声の長さ（秒）。声になる文字数との比で秒を文字数に直して間隔を測る。
    """
    options = {**FILL_DEFAULTS, **(options or {})}
    if options['gesture_interval_seconds'] <= 0 or options['gesture_min_gap_seconds'] < 0:
        raise ValueError('gesture_interval_seconds must be positive and gesture_min_gap_seconds must not be negative')
    segments = [dict(segment) for segment in segments]
    pool = [g for g in options['fill_gestures'] if g in set(gestures)]
    # LLMが返答全体に合うとして挙げた予備の候補は、補う身ぶりとして優先する（感情系でも本文に合う前提）。
    suggested = [g for g in segment_candidates(segments) if g in set(gestures)]
    # 予備だけ書いて本文のタグを忘れた返答は、ある程度の長さがあれば最初の候補を声の出る最初の区間に付ける。
    first = next((s for s in segments if spoken_length(s['text'])), None)
    if (suggested and first and not any(s['gesture'] for s in segments)
            and duration > options['gesture_alt_only_min_seconds']):
        first['gesture'] = suggested[0]
    pool = pool or suggested
    if not pool or duration < options['gesture_fill_min_seconds']:
        return segments
    # 同じ身ぶりが続くタグは後ろを外す（再生側も続けて同じ身ぶりは無視するので、見た目は変わらない）。
    last = None
    for segment in segments:
        if segment['gesture'] == last:
            segment['gesture'] = None
        elif segment['gesture']:
            last = segment['gesture']
    breaks, total = _clause_breaks(segments)
    if not total:
        return segments
    gap = options['gesture_min_gap_seconds'] * total / duration
    target = min(MAX_GESTURES, int(duration / options['gesture_interval_seconds']))
    placed = [(p, segments[i]['gesture']) for p, i, at in breaks if at == 0 and segments[i]['gesture']]
    # 間を空けた別々の身ぶりだけを数える（同じ身ぶりの繰り返しや、固まったタグは数に入れない）。
    kept = []
    for p, gesture in placed:
        if all(abs(p - q) >= gap and gesture != g for q, g in kept):
            kept.append((p, gesture))
    need = min(target - len(kept), MAX_GESTURES - len(placed))
    taken = {(i, at) for p, i, at in breaks if at == 0 and segments[i]['gesture']}
    added = []
    for _ in range(max(0, need)):
        points = [p for p, _ in placed + added]
        best = None
        for p, i, at in breaks:
            if (i, at) in taken or total - p < FILL_TAIL:
                continue
            # 発話の終わりも仮の身ぶりと見なし、最後に寄りすぎないようにする。
            room = min([abs(p - q) for q in points] + [total - p + gap / 2])
            if points and room < gap:
                continue
            if best is None or room > best[0]:
                best = (room, p, i, at)
        if best is None:
            break
        _, p, i, at = best
        taken.add((i, at))
        added.append((p, (i, at)))
    if not added:
        return segments
    used = [g for _, g in placed]
    choices = {}
    for p, (i, at) in sorted(added):
        clause = CLAUSE_END.split(segments[i]['text'][at:], 1)[0]
        neighbours = {g for q, g in placed + [(q, choices[k]) for q, k in added if k in choices]
                      if abs(q - p) < 2 * gap}
        # まだ使っていない身ぶりを優先する（「私…」が何度出ても同じ身ぶりを繰り返さない）。
        unused = [g for g in pool if g not in used]
        fresh_suggested = [g for g in suggested if g not in used and g not in neighbours]
        cued = [g for g in unused if FILL_CUES.get(g) and FILL_CUES[g].search(clause)]
        fresh = unused or [g for g in pool if g not in neighbours] or pool
        if fresh_suggested:
            gesture = fresh_suggested[0]
        else:
            gesture = cued[0] if cued else min(fresh, key=lambda g: (used.count(g), pool.index(g)))
        choices[(i, at)] = gesture
        used.append(gesture)
    result = []
    for i, segment in enumerate(segments):
        cuts = sorted(at for (j, at) in choices if j == i)
        edges = cuts + [len(segment['text'])]
        if not cuts or cuts[0] != 0:
            edges = [0] + edges
        for start, end in zip(edges, edges[1:]):
            gesture = choices.get((i, start), segment['gesture'] if start == 0 else None)
            piece = {'text': segment['text'][start:end], 'gesture': gesture}
            if start == 0 and segment.get('candidates'):
                piece['candidates'] = segment['candidates']
            result.append(piece)
    return result
