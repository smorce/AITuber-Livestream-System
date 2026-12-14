"""発話ランタイムを合成データと外部呼び出しのモックで計測する。"""
from array import array
import asyncio
import io
import json
import os
from pathlib import Path
from random import Random
import sys
from tempfile import TemporaryDirectory
from time import perf_counter_ns
import tracemalloc
from unittest.mock import patch
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx

import avatar_runtime as avatar
import encode_soulx
from speech_runtime import SpeechRuntime
from video_runtime import VideoRuntime


GESTURES = ['palm_up', 'emphasis', 'hand_chest', 'think']


def synthetic_wav(width, rate, channels, seconds, pattern):
    rng = Random(20261215)
    full = 2 ** (width * 8 - 1)
    tone = array({2: 'h', 4: 'i'}[width],
                 (rng.randrange(-full // 4, full // 4) for _ in range(rate * channels)))
    if pattern == 'quiet':
        tone = array(tone.typecode, (sample // 128 for sample in tone))
    elif pattern == 'quiet_pulses':
        tone = array(tone.typecode, [0]) * len(tone)
        for i in range(0, len(tone), rate * channels // 100):
            tone[i] = full // 8
    if sys.byteorder == 'big':
        tone.byteswap()
    signal = tone.tobytes()
    quarter = rate // 4 * width * channels
    silence = bytes(len(signal))
    if pattern == 'leading':
        half = 2 * quarter
        blocks = [silence[:half] + signal[half:]] + [signal] * (seconds - 1)
    elif pattern == 'interrupted':
        blocks = [signal[:quarter] + silence[quarter:-quarter] + signal[-quarter:]] * seconds
    elif pattern in ('quiet', 'quiet_pulses'):
        blocks = [signal] * seconds
    else:
        blocks = [silence] * seconds
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as wav:
        wav.setparams((channels, width, rate, 0, 'NONE', 'not compressed'))
        for block in blocks:
            wav.writeframesraw(block)
    return stream.getvalue()


def wav_cases(quick=False):
    for width in (2, 4):
        for rate in (24000, 48000):
            for channels in (1, 2):
                for seconds in ((1, 10) if quick else (1, 10, 60, 120)):
                    for pattern in ('leading', 'interrupted', 'silent'):
                        yield width, rate, channels, seconds, pattern


def long_text():
    sentence = ('例えば、私の話の大事なところです。どうかしら。' * 3)[:50]
    return sentence, ''.join(f'[{GESTURES[i % len(GESTURES)]}]{sentence}' for i in range(200))


def parse_tags(text, size):
    tags = avatar.GestureTagFilter(GESTURES)
    for start in range(0, len(text), size):
        tags.feed(text[start:start + size])
    tags.finish()
    return tags.segments()


class FakeProcess:
    returncode = None

    def terminate(self):
        self.returncode = 0

    async def wait(self):
        self.returncode = 0
        return 0


async def speech_calls(root, audio, repetitions):
    clients, spawns = 0, 0
    real_client = httpx.AsyncClient

    def upstream(request):
        if request.url.path == '/v1/models':
            return httpx.Response(200, json={'data': [
                {'id': 'mock-model', 'speech': {'task': 'synthesis', 'device': 'cpu'}}]})
        return httpx.Response(200, content=audio)

    def client(**kwargs):
        nonlocal clients
        clients += 1
        return real_client(transport=httpx.MockTransport(upstream), **kwargs)

    async def spawn(*args, **kwargs):
        nonlocal spawns
        spawns += 1
        return FakeProcess()

    runtime = SpeechRuntime({'executable': 'speech-mock', 'model': 'mock-model',
                             'base_url': 'http://speech.invalid', 'device': 'cpu',
                             'timeout_seconds': 2, 'instructions': '', 'seed': 42}, root)
    with patch('speech_runtime.httpx.AsyncClient', client), patch('asyncio.create_subprocess_exec', spawn):
        try:
            start = perf_counter_ns()
            for _ in range(repetitions):
                assert await runtime.synthesize('合成テストです。') == audio
            elapsed = (perf_counter_ns() - start) / repetitions / 1e6
        finally:
            await runtime.stop()
    return elapsed, clients, spawns


async def video_calls(root, audio, repetitions, duration=1):
    kit = root / 'kit'
    runtime = kit / 'runtime'
    runtime.mkdir(parents=True)
    (runtime / 'audiocpp_cli.exe').touch()
    for index in range(8):
        (runtime / str(index) / 'bin').mkdir(parents=True)
    model = kit / 'audio.cpp/models/SoulX-FlashHead-GGUF/SoulX-FlashHead-Lite-Q8_0.gguf'
    model.parent.mkdir(parents=True)
    model.touch()

    commands = []
    video = VideoRuntime({'kit': 'kit', 'disk_reserve_gib': 0}, root, root / 'work')

    async def spawn(*args, stdout, **kwargs):
        commands.append(args)
        if args[0] == 'ffprobe':
            stdout.write(json.dumps({'streams': [
                {'codec_type': 'video', 'codec_name': 'h264', 'duration': duration},
                {'codec_type': 'audio', 'codec_name': 'aac', 'duration': duration}]}).encode())
        elif '--output' in args:
            Path(args[-1]).write_bytes(b'mock video')
        return FakeProcess()

    with patch('asyncio.create_subprocess_exec', spawn):
        start = perf_counter_ns()
        for index in range(repetitions):
            assert (await video.generate(f'{index:032x}', audio)).is_file()
        elapsed = (perf_counter_ns() - start) / repetitions / 1e6
    return elapsed, len(commands) / repetitions


def encode_call(root, audio):
    artifacts = root / 'artifacts'
    artifacts.mkdir()
    source = root / 'generated.wav'
    source.write_bytes(audio)
    meta = {'width': 96, 'height': 96, 'fps': 25, 'format': 'rgb24', 'frames': 10}
    artifact = json.dumps({'meta': meta, 'payload_hex': (bytes(96 * 96 * 3 * 10)).hex()})
    for index in range(3):
        (artifacts / f'soulx_flashhead_video_{index}.json').write_text(artifact, encoding='utf-8')
    process = FakeProcess()
    process.stdin = io.BytesIO()
    process.wait = lambda: 0
    process.poll = lambda: 0
    with patch('encode_soulx.subprocess.Popen', return_value=process):
        encode_soulx.encode(artifacts, source, root / 'mock.mp4')


def extra_metrics(root, quick):
    root.mkdir()
    metrics = {}
    for pattern in ('quiet', 'quiet_pulses'):
        quiet = synthetic_wav(4, 48000, 2, 10 if quick else 120, pattern)
        start = perf_counter_ns()
        assert avatar.voiced_span(quiet) is None
        elapsed = (perf_counter_ns() - start) / 1e6
        metrics[f'span_{pattern}_32b_48k_2ch'] = {'value': elapsed, 'unit': 'ms', 'better': 'lower'}
    audio = synthetic_wav(4, 48000, 2, 10, 'leading')
    for name, call in (
        ('speech', speech_calls(root / 'speech', audio, 2)),
        ('video', video_calls(root / 'video', audio, 2, duration=10)),
    ):
        tracemalloc.start()
        try:
            asyncio.run(call)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        metrics[f'{name}_mock_peak_alloc'] = {'value': peak, 'unit': 'bytes', 'better': 'lower'}
    return metrics


def main():
    quick = os.environ.get('BENCH_QUICK') == '1'
    metrics = {}

    def record(name, value, unit='ms'):
        metrics[name] = {'value': value, 'unit': unit, 'better': 'lower'}

    def measure(name, call, repetitions=1):
        start = perf_counter_ns()
        for _ in range(repetitions):
            call()
        record(name, (perf_counter_ns() - start) / repetitions / 1e6)

    audio = synthetic_wav(2, 24000, 1, 1, 'interrupted')
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        elapsed, clients, spawns = asyncio.run(speech_calls(root / 'speech', audio, 24))
        record('speech_mock', elapsed)
        record('speech_clients_24_calls', clients, 'count')
        record('speech_processes_24_calls', spawns, 'count')
        elapsed, commands = asyncio.run(video_calls(root, audio, 8))
        record('video_mock', elapsed)
        record('video_processes_per_call', commands, 'count')
        measure('encode_mock', lambda: encode_call(root, audio))
        metrics.update(extra_metrics(root / 'extra', quick))

    for width, rate, channels, seconds, pattern in wav_cases(quick):
        data = synthetic_wav(width, rate, channels, seconds, pattern)
        suffix = f'{width * 8}b_{rate // 1000}k_{channels}ch_{seconds}s_{pattern}'
        measure('span_' + suffix, lambda: avatar.voiced_span(data))
        measure('onset_' + suffix, lambda: avatar.voiced_onset(data))

    data = synthetic_wav(4, 48000, 2, 120 if not quick else 10, 'leading')
    measure('read_wav', lambda: avatar._read(data), 8)
    measure('wav_duration', lambda: avatar.wav_duration(data), 8)
    sentence, tagged = long_text()
    prose = sentence * 200
    segments = [{'text': prose, 'gesture': None, 'candidates': ['think']}]
    tagged_segments = [{'text': sentence, 'gesture': GESTURES[i % len(GESTURES)]}
                       for i in range(200)]
    chunks = [(sentence, audio)] * 200
    measure('spoken_length', lambda: avatar.spoken_length(prose), 10)
    measure('segment_candidates', lambda: avatar.segment_candidates(
        tagged_segments + segments), 200)
    measure('gesture_filter_tokens', lambda: parse_tags(tagged, 7), 8)
    measure('gesture_filter_single_chars', lambda: parse_tags(tagged, 1), 8)
    measure('fill_gestures', lambda: avatar.fill_gestures(segments, GESTURES, 120), 4)
    measure('text_anchors', lambda: avatar.text_anchors(tagged_segments, chunks))

    print(json.dumps({'area': 'runtime', 'metrics': metrics}))


if __name__ == '__main__':
    main()
