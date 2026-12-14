from array import array
import asyncio
import io
import math
from random import Random
import sys
import wave

import httpx
import pytest

import avatar_runtime as avatar
from bench.runtime_bench import FakeProcess, GESTURES, long_text, synthetic_wav, wav_cases
from speech_runtime import SpeechRuntime


def reference_span(data, threshold_db=avatar.VOICED_DB, window=0.01):
    # 変更前のWAV読み取り、正規化、累積順序を参照実装として固定する。
    with wave.open(io.BytesIO(data), 'rb') as wav:
        channels, width, rate, frames = wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getnframes()
        raw = wav.readframes(frames)
    samples = array({2: 'h', 4: 'i'}[width], raw)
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


def assert_voice_matches(data, **kwargs):
    expected = reference_span(data, **kwargs)
    assert avatar.voiced_span(data, **kwargs) == expected
    assert avatar.voiced_onset(data, **kwargs) == (expected[0] if expected else None)


@pytest.mark.parametrize(('width', 'rate', 'channels', 'seconds', 'pattern'), list(wav_cases()))
def test_voice_matches_reference(width, rate, channels, seconds, pattern):
    assert_voice_matches(synthetic_wav(width, rate, channels, seconds, pattern))


def sample_wav(width, rate, channels, samples):
    samples = array({2: 'h', 4: 'i'}[width], samples)
    if sys.byteorder == 'big':
        samples.byteswap()
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as wav:
        wav.setparams((channels, width, rate, 0, 'NONE', 'not compressed'))
        wav.writeframes(samples.tobytes())
    return stream.getvalue()


@pytest.mark.parametrize('width', [2, 4])
@pytest.mark.parametrize('rate', [24000, 48000])
@pytest.mark.parametrize('channels', [1, 2])
def test_voice_at_threshold(width, rate, channels):
    full = 2 ** (8 * width - 1)
    step = rate // 100 * channels
    amplitude = round(full * 10 ** (avatar.VOICED_DB / 20))
    rng = Random(20261215)
    near = [rng.randrange(-amplitude, amplitude + 1) for _ in range(step)]
    for block in ([amplitude] * step, near):
        energy = sum((s / float(full)) ** 2 for s in block) / len(block)
        db = 10 * math.log10(energy)
        data = sample_wav(width, rate, channels, [0] * step + block + [amplitude] * channels)
        for threshold in (math.nextafter(db, -math.inf), db, math.nextafter(db, math.inf), avatar.VOICED_DB):
            assert_voice_matches(data, threshold_db=threshold)


def test_voice_handles_partial_and_empty_windows():
    assert_voice_matches(sample_wav(2, 24000, 1, []))
    data = sample_wav(4, 48000, 2, [0] * 2000 + [-(2 ** 31), 2 ** 31 - 1])
    for threshold in (-math.inf, -42, math.inf, math.nan):
        for window in (0, .01, 1):
            assert_voice_matches(data, threshold_db=threshold, window=window)
    assert_voice_matches(data[:-4])


def test_voice_preserves_original_rounding_at_a_32bit_boundary():
    # CPython 3.12 / glibc では整数二乗和だけで比べると、この窓が無音になる。
    block = [641985968, 1691764598, 1614015760, -547013895, 12861754, -1271405180, -686988096,
             -1618663459, -260297497, 2097074864, -1240270366, 111513045, 1595693050, 1767217890,
             1325563630, -1699430439, -643487946]
    data = sample_wav(4, 24000, 1, [0] * 17 + block + [0] * 17)
    assert_voice_matches(data, threshold_db=-4.528981635147988, window=17 / 24000)


@pytest.mark.parametrize('width', [2, 4])
def test_voice_with_quiet_nonzero_samples(width):
    full = 2 ** (8 * width - 1)
    for amplitude in (-full // 128 - 1, -full // 128, full // 128 - 1, full // 128):
        data = sample_wav(width, 48000, 2, [amplitude] * 960 + [0] * 960)
        for threshold in (-42, 20 * math.log10(1 / 128), -60):
            assert_voice_matches(data, threshold_db=threshold)


def test_wav_duration_reads_only_header(monkeypatch):
    data = synthetic_wav(4, 48000, 2, 1, 'leading')

    def unexpected_read(*args):
        pytest.fail('WAV duration requested PCM data')

    monkeypatch.setattr(wave.Wave_read, 'readframes', unexpected_read)
    assert avatar.wav_duration(data) == 1


class ReferenceTagFilter(avatar.GestureTagFilter):
    """区間に本文を1文字ずつ足していた変更前のフィルタ。"""

    def _close(self):
        if self.text.strip():
            self.done.append({'text': self.text, 'gesture': self.gesture})
        elif self.gesture:
            self.used -= 1
        self.text, self.gesture = '', None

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
            match = avatar.TAG.fullmatch(self.pending)
            if match:
                self.pending = ''
                self._tag(match.group(1))
            elif not avatar.TAG.fullmatch(self.pending + ']'):
                literal, self.pending = self.pending, ''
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


@pytest.mark.parametrize('size', [1, 7, 64, 25000])
def test_tag_filter_preserves_every_delta_and_segment(size):
    _, tagged = long_text()
    text = ('[palm_up][think] [hand_chest][][][[alt_think][unknown][123][日本語]'
            '[abcdefghijklmnopqrstu][abcdefghijklmnopqrstuvwxyz]' + tagged + '[alt_think][palm')
    old, new = ReferenceTagFilter(GESTURES), avatar.GestureTagFilter(GESTURES)
    old.text = ''
    for start in range(0, len(text), size):
        delta = text[start:start + size]
        assert new.feed(delta) == old.feed(delta)
        assert new.segments() == old.segments()
    assert new.finish() == old.finish()
    assert new.segments() == old.segments()
    assert new.finish() == old.finish()


def test_clause_breaks_match_prefix_counts():
    sentence, _ = long_text()
    segments = [{'text': '、 (? … \n' + sentence * 200 + '。'},
                {'text': ''}, {'text': '私…。\n \t大事なこと…。いい？'}]
    breaks, position = [], 0
    for i, segment in enumerate(segments):
        text = segment['text']
        breaks.append((position, i, 0))
        for match in avatar.CLAUSE_END.finditer(text):
            if match.end() < len(text):
                breaks.append((position + avatar.spoken_length(text[:match.end()]), i, match.end()))
        position += avatar.spoken_length(text)
    assert avatar._clause_breaks(segments) == (breaks, position)


def test_anchors_match_previous_search_with_silent_and_empty_chunks():
    audio = synthetic_wav(2, 24000, 1, 1, 'leading')
    silence = synthetic_wav(2, 24000, 1, 1, 'silent')
    chunks = [('…', audio), ('あい', audio), ('うえ', silence), ('お', audio), ('かきくけこ', audio)]
    segments = [
        {'text': 'あ', 'gesture': None, 'candidates': ['think', 'hand_chest']},
        {'text': 'いう', 'gesture': 'palm_up'}, {'text': 'え', 'gesture': 'emphasis'},
        {'text': '…', 'gesture': 'think'}, {'text': 'おかき', 'gesture': 'think'},
        {'text': 'くけこ', 'gesture': 'palm_up'}, {'text': '追加', 'gesture': 'emphasis'},
    ]
    assert avatar.text_anchors(segments, chunks) == [
        {'gesture': 'palm_up', 'anchor': 1.75, 'candidates': ['hand_chest']},
        {'gesture': 'think', 'anchor': 3.5},
        {'gesture': 'palm_up', 'anchor': 4.7},
    ]


def test_speech_reuses_client_until_stop_without_carrying_cookies(monkeypatch, tmp_path):
    clients, processes, timeouts = [], [], []
    real_client = httpx.AsyncClient
    audio = synthetic_wav(2, 24000, 1, 1, 'leading')

    def upstream(request):
        assert 'cookie' not in request.headers
        if request.url.path == '/v1/models':
            return httpx.Response(200, json={'data': [{'id': 'mock', 'speech': {'task': 'synthesis'}}]})
        timeouts.append(request.extensions['timeout']['read'])
        return httpx.Response(200, content=audio, headers={'Set-Cookie': 'session=mock'})

    def client(**kwargs):
        instance = real_client(transport=httpx.MockTransport(upstream), **kwargs)
        clients.append(instance)
        return instance

    async def spawn(*args, **kwargs):
        process = FakeProcess()
        processes.append(process)
        return process

    config = {'base_url': 'http://speech.invalid', 'executable': 'mock', 'model': 'mock',
              'device': 'cpu', 'timeout_seconds': 3, 'instructions': '', 'seed': 42}
    runtime = SpeechRuntime(config, tmp_path)
    monkeypatch.setattr('speech_runtime.httpx.AsyncClient', client)
    monkeypatch.setattr('asyncio.create_subprocess_exec', spawn)

    async def run():
        try:
            assert await runtime.synthesize('最初') == audio
            config['timeout_seconds'] = 5
            assert await runtime.synthesize('次') == audio
            assert len(clients) == 2
            assert len(processes) == 1
        finally:
            await runtime.stop()
        assert all(client.is_closed for client in clients)
        try:
            assert await runtime.synthesize('再起動') == audio
            assert len(clients) == 4
            assert len(processes) == 2
        finally:
            await runtime.stop()
        assert all(client.is_closed for client in clients)

    asyncio.run(run())
    assert timeouts == [3, 5, 5]
