import asyncio
import io
import json
import time
import wave
from pathlib import Path
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

import server
import video_diag


def _make_wav(seconds: float = 0.2, rate: int = 48000) -> bytes:
    buf = io.BytesIO()
    n_frames = int(rate * seconds)
    with wave.open(buf, 'wb') as w:
        w.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        w.writeframes(b'\x00\x10' * n_frames)
    return buf.getvalue()


def test_public_asset_set_matches_rglob_definition():
    expected = {
        'web/index.html', 'web/soulx-review.html', 'web/playback-core.js',
        'web/tv-controller.js', 'web/chat-bridge.js', 'web/avatar-core.js',
        'web/avatar-player.js', server.TV,
    }
    expected.update(p.name for p in server.ROOT.iterdir() if p.suffix.lower() in ('.mp4', '.png'))
    expected.update(
        p.relative_to(server.ROOT).as_posix()
        for p in (server.ROOT / 'avatar').rglob('*')
        if p.suffix.lower() in ('.png', '.json', '.mp4') and p.is_file()
    )
    assert server.PUBLIC == expected


def test_static_conditional_requests_return_304_and_preserve_policies():
    with TestClient(server.app) as client:
        # 2.3MB videos.json
        r = client.get('/avatar/rose/videos/videos.json')
        assert r.status_code == 200
        etag = r.headers['etag']
        lm = r.headers['last-modified']
        assert len(r.content) > 1_000_000

        # If-None-Match exact, wildcard, weak
        for inm in (etag, '*', f'W/{etag}'):
            r304 = client.get('/avatar/rose/videos/videos.json', headers={'If-None-Match': inm})
            assert r304.status_code == 304
            assert r304.content == b''
            assert r304.headers.get('etag') == etag
            assert r304.headers.get('x-content-type-options') == 'nosniff'

        # Mismatched If-None-Match overrides matching If-Modified-Since (RFC 9110)
        r200 = client.get(
            '/avatar/rose/videos/videos.json',
            headers={'If-None-Match': '"mismatch"', 'If-Modified-Since': lm},
        )
        assert r200.status_code == 200
        assert len(r200.content) == len(r.content)

        # If-Modified-Since match -> 304; old date -> 200
        r304_ims = client.get('/avatar/rose/videos/videos.json', headers={'If-Modified-Since': lm})
        assert r304_ims.status_code == 304
        assert r304_ims.content == b''

        r200_old = client.get(
            '/avatar/rose/videos/videos.json',
            headers={'If-Modified-Since': 'Thu, 01 Jan 1970 00:00:00 GMT'},
        )
        assert r200_old.status_code == 200

        # HTML & JS keep Cache-Control: no-cache on both 200 and 304
        for path in ('/', '/web/playback-core.js'):
            full = client.get(path)
            assert full.status_code == 200
            assert full.headers.get('cache-control') == 'no-cache'
            cond = client.get(path, headers={'If-None-Match': full.headers['etag']})
            assert cond.status_code == 304
            assert cond.content == b''
            assert cond.headers.get('cache-control') == 'no-cache'

        # mp4 supports both 304 and Range 206
        mp4 = sorted(p for p in server.PUBLIC if p.endswith('.mp4'))[0]
        mp4_url = '/' + quote(mp4, safe='/')
        rm = client.get(mp4_url)
        assert rm.status_code == 200
        rm304 = client.get(mp4_url, headers={'If-None-Match': rm.headers['etag']})
        assert rm304.status_code == 304
        assert rm304.content == b''
        rm_range = client.get(mp4_url, headers={'Range': 'bytes=0-15'})
        assert rm_range.status_code == 206
        assert len(rm_range.content) == 16

        # same_origin middleware still rejects cross-origin even with If-None-Match
        r403 = client.get(
            '/avatar/rose/videos/videos.json',
            headers={'Origin': 'https://example.com', 'If-None-Match': etag},
        )
        assert r403.status_code == 403


def test_lifespan_preloads_video_clip_names_and_handles_missing(monkeypatch):
    server._video_clips = None
    with TestClient(server.app):
        assert server._video_clips is not None
        assert len(server._video_clips) > 0

    server._video_clips = None
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'nonexistent.json'})
    with TestClient(server.app):
        assert server._video_clips == set()


def test_avatar_gestures_cache_invalidates_on_file_change(tmp_path, monkeypatch):
    (tmp_path / 'videos').mkdir()
    manifest = tmp_path / 'manifest.json'
    videos = tmp_path / 'videos/videos.json'
    manifest.write_text(json.dumps({'tags': {'deny': ['deny']}, 'videos': 'videos/videos.json'}), encoding='utf-8')
    videos.write_text(json.dumps({'keyframes': {'k1': ['emphasis']}}), encoding='utf-8')
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'manifest.json'})

    assert server.avatar_gestures() == ['emphasis']
    videos.write_text(json.dumps({'keyframes': {'k1': ['emphasis', 'wave']}}), encoding='utf-8')
    assert server.avatar_gestures() == ['emphasis', 'wave']
    videos.unlink()
    assert server.avatar_gestures() == ['deny']


def test_video_diag_burst_preserves_order_and_rotation(tmp_path, monkeypatch):
    path = tmp_path / 'video-diagnostics.jsonl'
    monkeypatch.setattr(server, 'VIDEO_DIAG_PATH', path)
    clips = {'clip.mp4'}
    monkeypatch.setattr(server, 'video_clip_names', lambda: clips)
    headers = {'Origin': 'http://testserver'}

    with TestClient(server.app) as client:
        with client.websocket_connect('/ws', headers=headers) as owner:
            assert owner.receive_json()['owner'] is True
            for i in range(100):
                owner.send_json({
                    'type': 'video_diag', 'at': 1_765_000_000_000 + i,
                    'kind': 'gap', 'run': 'burst', 'clip': 'clip.mp4', 'seconds': 0.1,
                })
            owner.send_json({'type': 'ping'})
            assert owner.receive_json()['type'] == 'pong'

    rows = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()]
    assert len(rows) == 100
    assert [r['at'] for r in rows] == [1_765_000_000_000 + i for i in range(100)]

    # Rotation check at limit
    rot_path = tmp_path / 'rot.jsonl'
    for i in range(10):
        video_diag.append(rot_path, {'at': 1_765_000_000_000 + i, 'kind': 'end', 'run': 'r1'}, limit=120)
    assert rot_path.stat().st_size <= 120
    assert (tmp_path / 'rot.jsonl.1').exists()
    assert not list(tmp_path.glob('rot.jsonl.2'))


def test_long_run_cleanup_on_errors_and_disconnects(monkeypatch):
    wav = _make_wav(0.05)

    async def run():
        orig_hub = server.hub
        h = server.Hub()
        server.hub = h

        class BrokenOwner:
            async def send_json(self, event):
                raise ConnectionResetError('socket closed')

        class BrokenMonitor:
            async def send_json(self, event):
                raise BrokenPipeError('monitor gone')

        class HealthyOwner:
            def __init__(self):
                self.events = []

            async def send_json(self, event):
                self.events.append(event)

        h.monitors.add(BrokenMonitor())
        h.owner = BrokenOwner()
        h.ready = True

        async def synth(text):
            return wav

        h.speech.synthesize = synth
        worker = asyncio.create_task(h.worker())
        try:
            # 1. Enqueue utterance when owner.send_json fails inside dispatch
            ident = await server.enqueue_speech(h.generation, [{'text': 'テスト。', 'gesture': 'wave'}], fill=False)
            for _ in range(100):
                if ident not in h.reserved:
                    break
                await asyncio.sleep(0.01)

            assert ident not in h.reserved
            assert ident not in h.audio
            assert ident not in h.gestures
            assert h.current is None
            assert h.owner is None
            assert len(h.monitors) == 0

            # 2. Healthy owner reconnects and subsequent utterances still dispatch
            healthy = HealthyOwner()
            h.owner = healthy
            h.ready = True
            for i in range(120):
                uid = await server.enqueue_speech(h.generation, [{'text': 'はい。', 'gesture': None}], fill=False)
                for _ in range(100):
                    if h.current == uid:
                        break
                    await asyncio.sleep(0.005)
                assert h.current == uid
                await h.set_speech_status(uid, 'completed', h.generation)
                h.audio.pop(uid, None)
                h.gestures.pop(uid, None)
                h.reserved.discard(uid)
                h.current = None
                await h.dispatch()

            assert len(healthy.events) == 120
            assert len(h.audio) == 0
            assert len(h.gestures) == 0
            assert len(h.video) == 0
            assert len(h.pending) == 0
            assert len(h.reserved) == 0
            assert len(h.speech_states) <= 40
        finally:
            server.hub = orig_hub
            worker.cancel()
            try:
                await worker
            except asyncio.CancelledError:
                pass

    asyncio.run(run())


def test_worker_offloads_heavy_sync_work_and_respects_generation(monkeypatch):
    wav5 = _make_wav(5.0)
    segments = [
        {'text': 'こんにちは、今日はいい天気ですね。', 'gesture': 'wave'},
        {'text': 'それで、これから配信を始めます。', 'gesture': 'palm_up'},
    ]

    async def run():
        h = server.Hub()
        done = asyncio.Event()

        class Owner:
            async def send_json(self, event):
                done.set()

        h.owner = Owner()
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

        assert max_lag_ms < 15.0, f'event loop stalled for {max_lag_ms:.2f} ms'

    asyncio.run(run())
