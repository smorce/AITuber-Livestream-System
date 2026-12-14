"""Server & video_diag benchmark (area=server).

Run from repo root without arguments:
    python bench/server_bench.py
    BENCH_QUICK=1 python bench/server_bench.py
"""
import asyncio
import io
import json
import os
import random
import resource
import statistics
import subprocess
import sys
import tempfile
import time
import tracemalloc
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

QUICK = os.environ.get('BENCH_QUICK') == '1'


def make_synth_wav(seconds: float, rate: int = 48000, seed: int = 42) -> bytes:
    """Synthesize deterministic mono 16-bit PCM WAV without numpy or reference audio."""
    rng = random.Random(seed)
    n_frames = int(rate * seconds)
    # Generate a simple square/triangle-like voiced wave with fixed seed jitter
    buf = io.BytesIO()
    samples = bytearray(n_frames * 2)
    step = max(1, rate // 220)
    for i in range(n_frames):
        val = 4000 if (i % step) < (step // 2) else -4000
        val += rng.randint(-100, 100)
        samples[2 * i] = val & 0xFF
        samples[2 * i + 1] = (val >> 8) & 0xFF
    with wave.open(buf, 'wb') as w:
        w.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        w.writeframes(bytes(samples))
    return buf.getvalue()


def bench_import_startup(runs: int) -> tuple[float, float]:
    """(a) Measure fresh-process `import server` time (ms) and RSS (MB)."""
    code = (
        "import resource, time; "
        "t0 = time.perf_counter(); "
        "import server; "
        "t1 = time.perf_counter(); "
        "rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0; "
        "print(f'{(t1 - t0) * 1000:.4f},{rss:.4f}')"
    )
    times = []
    rss_vals = []
    for _ in range(runs):
        out = subprocess.check_output(
            [sys.executable, '-c', code],
            cwd=str(ROOT),
            text=True,
        ).strip()
        ms_s, rss_s = out.splitlines()[-1].split(',')
        times.append(float(ms_s))
        rss_vals.append(float(rss_s))
    return statistics.median(times), statistics.median(rss_vals)


def bench_static_and_presets(runs: int) -> tuple[float, int, float]:
    """(b) Conditional GET on videos.json + (c) GET /api/presets via TestClient."""
    from fastapi.testclient import TestClient
    import server

    with TestClient(server.app) as client:
        base_resp = client.get('/avatar/rose/videos/videos.json')
        assert base_resp.status_code == 200
        etag = base_resp.headers.get('etag', '')
        cond_times = []
        cond_bytes = 0
        for _ in range(runs):
            t0 = time.perf_counter()
            r = client.get('/avatar/rose/videos/videos.json', headers={'If-None-Match': etag})
            cond_times.append((time.perf_counter() - t0) * 1000.0)
            cond_bytes = len(r.content)

        # Warmup once then measure presets
        client.get('/api/presets')
        preset_times = []
        for _ in range(runs):
            t0 = time.perf_counter()
            rp = client.get('/api/presets')
            assert rp.status_code == 200
            preset_times.append((time.perf_counter() - t0) * 1000.0)

    return statistics.median(cond_times), cond_bytes, statistics.median(preset_times)


def bench_first_video_diag(runs: int) -> float:
    """(c) Measure first video_diag handling latency on WebSocket after startup."""
    from fastapi.testclient import TestClient
    import server

    clips = server.video_clip_names()
    sample_clip = sorted(clips)[0] if clips else '待機.mp4'
    event = {'type': 'video_diag', 'at': 1765000000000, 'kind': 'gap',
             'run': 'bench', 'clip': sample_clip, 'seconds': 0.25}
    latencies = []
    with tempfile.TemporaryDirectory() as td:
        orig_path = server.VIDEO_DIAG_PATH
        try:
            for i in range(runs):
                server._video_clips = None
                server.VIDEO_DIAG_PATH = Path(td) / f'diag-{i}.jsonl'
                with TestClient(server.app) as client:
                    with client.websocket_connect('/ws', headers={'Origin': 'http://testserver'}) as ws:
                        ws.receive_json()
                        t0 = time.perf_counter()
                        ws.send_json(event)
                        ws.send_json({'type': 'ping'})
                        msg = ws.receive_json()
                        assert msg['type'] == 'pong'
                        latencies.append((time.perf_counter() - t0) * 1000.0)
        finally:
            server.VIDEO_DIAG_PATH = orig_path
            server._video_clips = None
    return statistics.median(latencies)


def bench_video_diag_append(count: int) -> float:
    """(d) Measure throughput (ops/s) of video_diag.append including rotation."""
    import video_diag

    row = {'at': 1765000000000, 'kind': 'gap', 'run': 'bench', 'clip': '待機.mp4', 'seconds': 0.3}
    with tempfile.TemporaryDirectory() as td:
        path = Path(td) / 'diag.jsonl'
        # Warmup
        for _ in range(20):
            video_diag.append(path, row)
        path.unlink(missing_ok=True)
        t0 = time.perf_counter()
        for _ in range(count):
            video_diag.append(path, row, limit=512 * 1024)
        elapsed = time.perf_counter() - t0
    return count / elapsed


def bench_video_diag_loop_stall(count: int) -> float:
    """(d) Measure max event-loop tick lag while processing video_diag bursts."""
    import server

    clips = server.video_clip_names()
    sample_clip = sorted(clips)[0] if clips else '待機.mp4'
    event = {'type': 'video_diag', 'at': 1765000000000, 'kind': 'gap',
             'run': 'bench', 'clip': sample_clip, 'seconds': 0.3}

    async def run():
        max_lag_ms = 0.0
        stop = False

        async def probe():
            nonlocal max_lag_ms
            prev = time.perf_counter()
            while not stop:
                await asyncio.sleep(0.001)
                now = time.perf_counter()
                lag = (now - prev - 0.001) * 1000.0
                if lag > max_lag_ms:
                    max_lag_ms = lag
                prev = now

        with tempfile.TemporaryDirectory() as td:
            orig_path = server.VIDEO_DIAG_PATH
            server.VIDEO_DIAG_PATH = Path(td) / 'diag.jsonl'
            server.video_clip_names()
            task = asyncio.create_task(probe())
            await asyncio.sleep(0.005)
            try:
                for _ in range(count):
                    if hasattr(server, 'record_video_diag_async'):
                        await server.record_video_diag_async(event)
                    else:
                        server.record_video_diag(event)
            finally:
                stop = True
                await task
                server.VIDEO_DIAG_PATH = orig_path
                server._video_clips = None
        return max(0.0, max_lag_ms)

    return asyncio.run(run())


def bench_long_run_utterances(n_utterances: int) -> tuple[int, int]:
    """(e) Simulate n_utterances with Hub and measure tracemalloc delta (bytes) and retained state count."""
    import server

    wav_short = make_synth_wav(0.1, rate=48000, seed=42)

    async def run():
        orig_hub = server.hub
        h = server.Hub()
        server.hub = h
        class DummyOwner:
            async def send_json(self, event):
                pass

        h.owner = DummyOwner()
        h.ready = True

        async def synth(text):
            return wav_short

        h.speech.synthesize = synth
        worker = asyncio.create_task(h.worker())

        async def one():
            ident = await server.enqueue_speech(h.generation, [{'text': 'こんにちは。', 'gesture': 'wave'}], fill=False)
            while h.current != ident:
                await asyncio.sleep(0)
            await h.set_speech_status(ident, 'playing', h.generation)
            await h.set_speech_status(ident, 'finishing', h.generation)
            await h.set_speech_status(ident, 'completed', h.generation)
            h.audio.pop(ident, None)
            h.gestures.pop(ident, None)
            h.reserved.discard(ident)
            h.current = None
            await h.dispatch()

        try:
            for _ in range(45):
                await one()
            tracemalloc.start()
            cur0, _ = tracemalloc.get_traced_memory()
            for _ in range(n_utterances):
                await one()
            cur1, _ = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            retained = (len(h.audio) + len(h.gestures) + len(h.video)
                        + len(h.pending) + len(h.reserved) + len(h.monitors))
            return max(0, cur1 - cur0), retained
        finally:
            server.hub = orig_hub
            worker.cancel()
            try:
                await worker
            except asyncio.CancelledError:
                pass

    return asyncio.run(run())


def bench_worker_loop_stall(runs: int) -> float:
    """(f) Measure max event-loop stall while Hub.worker processes a 10s synthetic WAV utterance."""
    import server

    wav5 = make_synth_wav(5.0, rate=48000, seed=42)
    segments = [
        {'text': 'こんにちは、今日はいい天気ですね。', 'gesture': 'wave'},
        {'text': 'それで、これから配信を始めますよ。', 'gesture': 'palm_up'},
    ]

    async def run_once():
        h = server.Hub()
        done = asyncio.Event()

        class DummyOwner:
            async def send_json(self, event):
                done.set()

        h.owner = DummyOwner()
        h.ready = True

        async def synth(text):
            return wav5

        h.speech.synthesize = synth
        ident = 'a' * 32
        h.reserved.add(ident)
        h.jobs.put_nowait((ident, 0, segments, True))
        max_lag_ms = 0.0
        stop = False

        async def probe():
            nonlocal max_lag_ms
            prev = time.perf_counter()
            while not stop:
                await asyncio.sleep(0.001)
                now = time.perf_counter()
                lag = (now - prev - 0.001) * 1000.0
                if lag > max_lag_ms:
                    max_lag_ms = lag
                prev = now

        probe_task = asyncio.create_task(probe())
        worker = asyncio.create_task(h.worker())
        try:
            await asyncio.wait_for(done.wait(), 10)
        finally:
            stop = True
            await probe_task
            worker.cancel()
            try:
                await worker
            except asyncio.CancelledError:
                pass
        return max(0.0, max_lag_ms)

    lags = [asyncio.run(run_once()) for _ in range(runs)]
    return statistics.median(lags)


def main() -> None:
    runs = 3 if QUICK else 7
    diag_count = 150 if QUICK else 500
    utter_count = 1000

    import_ms, rss_mb = bench_import_startup(runs)
    cond_ms, cond_bytes, presets_ms = bench_static_and_presets(runs)
    first_diag_ms = bench_first_video_diag(runs)
    append_ops = bench_video_diag_append(diag_count)
    diag_stall_ms = bench_video_diag_loop_stall(100)
    mem_delta_bytes, retained_count = bench_long_run_utterances(utter_count)
    worker_stall_ms = bench_worker_loop_stall(runs)

    result = {
        'area': 'server',
        'metrics': {
            'import_time_ms': {'value': round(import_ms, 3), 'unit': 'ms', 'better': 'lower'},
            'startup_rss_mb': {'value': round(rss_mb, 3), 'unit': 'MB', 'better': 'lower'},
            'conditional_get_ms': {'value': round(cond_ms, 3), 'unit': 'ms', 'better': 'lower'},
            'conditional_get_bytes': {'value': int(cond_bytes), 'unit': 'bytes', 'better': 'lower'},
            'presets_get_ms': {'value': round(presets_ms, 3), 'unit': 'ms', 'better': 'lower'},
            'first_video_diag_ms': {'value': round(first_diag_ms, 3), 'unit': 'ms', 'better': 'lower'},
            'video_diag_append_ops_s': {'value': round(append_ops, 1), 'unit': 'ops/s', 'better': 'higher'},
            'video_diag_loop_stall_ms': {'value': round(diag_stall_ms, 3), 'unit': 'ms', 'better': 'lower'},
            'utterances_1000_delta_bytes': {'value': int(mem_delta_bytes), 'unit': 'bytes', 'better': 'lower'},
            'utterances_1000_retained': {'value': int(retained_count), 'unit': 'count', 'better': 'lower'},
            'worker_loop_stall_ms': {'value': round(worker_stall_ms, 3), 'unit': 'ms', 'better': 'lower'},
        },
    }
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
