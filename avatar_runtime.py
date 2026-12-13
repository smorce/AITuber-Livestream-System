"""静止画アバター用の返答区間・身ぶり時刻の処理（realtime_anime_avatar_spec.md 5章・6.1）。"""
from array import array
import io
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
        self.text = ''
        self.gesture = None
        self.used = 0
        self.done = []
        self.candidates = []

    def _close(self):
        if self.text.strip():
            self.done.append({'text': self.text, 'gesture': self.gesture})
        elif self.gesture:
            self.used -= 1
        self.text, self.gesture = '', None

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
        for match in CLAUSE_END.finditer(text):
            if match.end() < len(text):
                breaks.append((position + spoken_length(text[:match.end()]), i, match.end()))
        position += spoken_length(text)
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
