"""第1便T3（eab944f）のレビュー指摘5点の再現・回帰テスト。

改善前（95c8dd5）の挙動、または指示書の期待仕様に合わせる。
"""
import asyncio
import json
import os
import shutil
import threading
from contextlib import suppress
from pathlib import Path

import pytest
from fastapi import WebSocketDisconnect

import server
import video_diag
from server import Hub

AT = 1_700_000_000_000


class FakeWebSocket:
    """server.websocket を直接呼ぶための最小の接続。receive は投入された順に返す。"""

    def __init__(self, query=None, fail_send=False):
        self.headers = {'origin': 'http://testserver', 'host': 'testserver'}
        self.query_params = query or {}
        self.sent = []
        self.inbox = asyncio.Queue()
        self.fail_send = fail_send

    async def accept(self):
        pass

    async def close(self, code=1000):
        pass

    async def send_json(self, data):
        if self.fail_send:
            raise WebSocketDisconnect(1006)
        self.sent.append(data)

    async def receive_json(self):
        item = await self.inbox.get()
        if isinstance(item, BaseException):
            raise item
        return item


async def _until(condition, timeout=5.0):
    loop = asyncio.get_running_loop()
    end = loop.time() + timeout
    while not condition():
        if loop.time() > end:
            raise AssertionError('condition not reached')
        await asyncio.sleep(0.005)


def _blocking_cleanup():
    """スレッドで走る cleanup を、テスト側が release するまで止めておく。"""
    started, release, calls = threading.Event(), threading.Event(), []

    def cleanup(ident):
        calls.append(ident)
        started.set()
        release.wait(5)
    return cleanup, started, release, calls


# (1) /api/clear は開始時点の処理だけをキャンセルする

def test_clear_does_not_cancel_llm_or_synth_started_during_cleanup(monkeypatch):
    async def run():
        hub = Hub()
        monkeypatch.setattr(server, 'hub', hub)
        cleanup, started, release, _ = _blocking_cleanup()
        monkeypatch.setattr(hub.video_runtime, 'cleanup', cleanup)
        old_llm = asyncio.create_task(asyncio.sleep(10))
        old_synth = asyncio.create_task(asyncio.sleep(10))
        hub.llm_task, hub.synth_task = old_llm, old_synth
        hub.video['old'] = Path('old.mp4')

        clearing = asyncio.create_task(server.clear())
        await asyncio.to_thread(started.wait, 5)
        # clear が動画の後始末を待っている間に、次の発話（LLM応答と合成）が始まる。
        new_llm = asyncio.create_task(asyncio.sleep(10))
        new_synth = asyncio.create_task(asyncio.sleep(10))
        hub.llm_task, hub.synth_task = new_llm, new_synth
        release.set()
        result = await clearing
        try:
            assert result == {'generation': 1}
            assert old_llm.cancelling() and old_synth.cancelling()
            assert not new_llm.cancelling() and not new_synth.cancelling()
        finally:
            for task in (old_llm, old_synth, new_llm, new_synth):
                task.cancel()
            await asyncio.gather(old_llm, old_synth, new_llm, new_synth, return_exceptions=True)
    asyncio.run(run())


def test_clear_still_cancels_tasks_that_existed_when_it_started(monkeypatch):
    async def run():
        hub = Hub()
        monkeypatch.setattr(server, 'hub', hub)
        llm = asyncio.create_task(asyncio.sleep(10))
        synth = asyncio.create_task(asyncio.sleep(10))
        hub.llm_task, hub.synth_task = llm, synth
        await server.clear()
        assert llm.cancelling() and synth.cancelling()
        await asyncio.gather(llm, synth, return_exceptions=True)
        assert llm.cancelled() and synth.cancelled()
    asyncio.run(run())


# (2) 古い接続の切断処理は、新しい接続の発話・資源を解放しない

def test_old_owner_disconnect_does_not_release_new_owner_speech(monkeypatch):
    async def run():
        hub = Hub()
        monkeypatch.setattr(server, 'hub', hub)
        monkeypatch.setitem(server.CONFIG, 'avatar', {})
        cleanup, started, release, calls = _blocking_cleanup()
        monkeypatch.setattr(hub.video_runtime, 'cleanup', cleanup)

        old = FakeWebSocket()
        old_task = asyncio.create_task(server.websocket(old))
        await _until(lambda: hub.owner is old)
        hub.current = 'a1'
        hub.audio['a1'] = b'a'
        hub.video['a1'] = Path('a1.mp4')
        hub.reserved.add('a1')
        await hub.set_speech_status('a1', 'playing', hub.generation)

        old.inbox.put_nowait(WebSocketDisconnect(1006))
        await asyncio.to_thread(started.wait, 5)
        # 古い接続の後始末が動画の削除を待っている間に、利用者が clear し、新しいTVが接続して次の発話を始める。
        await server.clear()
        new = FakeWebSocket()
        new_task = asyncio.create_task(server.websocket(new))
        await _until(lambda: hub.owner is new)
        hub.audio['b1'] = b'b'
        hub.reserved.add('b1')
        hub.pending.append('b1')
        await hub.set_speech_status('b1', 'waiting', hub.generation)
        new.inbox.put_nowait({'type': 'ready', 'ready': True})
        await _until(lambda: hub.current == 'b1')

        release.set()
        await old_task
        try:
            assert calls == ['a1']
            assert hub.owner is new and hub.ready
            assert hub.current == 'b1'
            assert hub.audio.get('b1') == b'b'
            assert 'b1' in hub.reserved
            assert hub.speech_states['b1']['phase'] == 'preparing_playback'
            assert any(e.get('type') == 'utterance' and e.get('id') == 'b1' for e in new.sent)
        finally:
            new_task.cancel()
            with suppress(asyncio.CancelledError):
                await new_task
    asyncio.run(run())


def test_owner_disconnect_still_releases_its_own_speech(monkeypatch):
    async def run():
        hub = Hub()
        monkeypatch.setattr(server, 'hub', hub)
        calls = []
        monkeypatch.setattr(hub.video_runtime, 'cleanup', calls.append)
        ws = FakeWebSocket()
        task = asyncio.create_task(server.websocket(ws))
        await _until(lambda: hub.owner is ws)
        hub.current = 'a1'
        hub.audio['a1'] = b'a'
        hub.video['a1'] = Path('a1.mp4')
        hub.reserved.add('a1')
        await hub.set_speech_status('a1', 'playing', hub.generation)
        ws.inbox.put_nowait(WebSocketDisconnect(1006))
        await task
        assert calls == ['a1']
        assert hub.owner is None and not hub.ready and hub.current is None
        assert 'a1' not in hub.audio and 'a1' not in hub.reserved
        assert hub.speech_states['a1']['phase'] == 'failed'
    asyncio.run(run())


def test_owner_whose_first_send_fails_is_released(monkeypatch):
    async def run():
        hub = Hub()
        monkeypatch.setattr(server, 'hub', hub)
        ws = FakeWebSocket(fail_send=True)
        with suppress(WebSocketDisconnect, RuntimeError):
            await server.websocket(ws)
        assert hub.owner is None
        assert not hub.ready
        # 次に来たTVが再生権を取れる。
        nxt = FakeWebSocket()
        task = asyncio.create_task(server.websocket(nxt))
        await _until(lambda: nxt.sent)
        assert nxt.sent[0]['type'] == 'hello' and nxt.sent[0]['owner'] is True
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
    asyncio.run(run())


def test_monitor_whose_first_send_fails_is_released(monkeypatch):
    async def run():
        hub = Hub()
        monkeypatch.setattr(server, 'hub', hub)
        ws = FakeWebSocket(query={'role': 'chat'}, fail_send=True)
        with suppress(WebSocketDisconnect, RuntimeError):
            await server.websocket(ws)
        assert ws not in hub.monitors
    asyncio.run(run())


# (3) keyframes が無い動画一覧では静止画タグへフォールバックする

def _avatar_root(tmp_path, monkeypatch, graph):
    (tmp_path / 'videos').mkdir()
    (tmp_path / 'manifest.json').write_text(
        json.dumps({'tags': {'deny': ['deny'], 'smile': ['smile']}, 'videos': 'videos/videos.json'}), encoding='utf-8')
    (tmp_path / 'videos/videos.json').write_text(json.dumps(graph), encoding='utf-8')
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'manifest.json'})
    monkeypatch.setattr(server, '_gestures_cache_key', None)
    monkeypatch.setattr(server, '_gestures_cache_value', None)
    monkeypatch.setattr(server, '_video_clips', None)


def test_avatar_gestures_fall_back_to_tags_without_keyframes(tmp_path, monkeypatch):
    _avatar_root(tmp_path, monkeypatch, {'home': '正面', 'clips': [{'file': 'a.mp4'}]})
    assert server.avatar_gestures() == ['deny', 'smile']


def test_preloaded_gestures_fall_back_to_tags_without_keyframes(tmp_path, monkeypatch):
    _avatar_root(tmp_path, monkeypatch, {'home': '正面', 'clips': [{'file': 'a.mp4'}]})
    server._preload_avatar_metadata()
    assert server.avatar_gestures() == ['deny', 'smile']
    assert server.video_clip_names() == {'a.mp4'}


def test_avatar_gestures_still_use_keyframes_when_present(tmp_path, monkeypatch):
    _avatar_root(tmp_path, monkeypatch, {'keyframes': {'正面': [], '強調': ['emphasis']}})
    assert server.avatar_gestures() == ['emphasis']


# (4) video_diag の改行は 95c8dd5（テキストモード追記＝OSの改行）と同じ

def test_video_diag_line_ending_matches_platform_text_mode(tmp_path):
    path = tmp_path / 'diag.jsonl'
    data = {'at': AT, 'kind': 'end', 'run': 'r1'}
    video_diag.append(path, data)
    # 95c8dd5 の append は path.open('a', encoding='utf-8') で書いていた。同じ環境で同じバイト列になること。
    reference = tmp_path / 'reference.jsonl'
    with reference.open('a', encoding='utf-8') as f:
        f.write(json.dumps(data, ensure_ascii=False, separators=(',', ':')) + '\n')
    assert path.read_bytes() == reference.read_bytes()


def test_video_diag_writes_crlf_where_the_os_newline_is_crlf(tmp_path, monkeypatch):
    # Windows（os.linesep が CRLF）では、改善前はテキストモードで CRLF になっていた。
    monkeypatch.setattr(os, 'linesep', '\r\n')
    path = tmp_path / 'diag.jsonl'
    video_diag.append(path, {'at': AT, 'kind': 'end', 'run': 'r1'})
    video_diag.append(path, {'at': AT + 1, 'kind': 'end', 'run': 'r1'})
    assert path.read_bytes() == (b'{"at":1700000000000,"kind":"end","run":"r1"}\r\n'
                                 b'{"at":1700000000001,"kind":"end","run":"r1"}\r\n')


# (5) 壊れたシンボリックリンクは公開しない／ログフォルダが消えても書き続ける

def _symlink(target, link):
    try:
        os.symlink(target, link)
    except (OSError, NotImplementedError):
        pytest.skip('symlinks are not available')


def test_public_assets_exclude_broken_symlinks(tmp_path):
    (tmp_path / 'avatar/rose').mkdir(parents=True)
    (tmp_path / 'avatar/rose/ok.png').write_bytes(b'png')
    (tmp_path / 'ok.mp4').write_bytes(b'mp4')
    _symlink(tmp_path / 'missing.png', tmp_path / 'avatar/rose/broken.png')
    _symlink(tmp_path / 'missing.mp4', tmp_path / 'broken.mp4')
    _symlink(tmp_path / 'avatar/rose/ok.png', tmp_path / 'avatar/rose/alias.png')
    public = server._collect_public(tmp_path)
    assert 'avatar/rose/ok.png' in public and 'ok.mp4' in public
    assert 'avatar/rose/alias.png' in public
    assert 'avatar/rose/broken.png' not in public
    assert 'broken.mp4' not in public


def test_video_diag_recreates_deleted_log_folder(tmp_path, monkeypatch):
    path = tmp_path / 'runtime' / 'video-diagnostics.jsonl'
    monkeypatch.setattr(server, 'VIDEO_DIAG_PATH', path)
    monkeypatch.setattr(server, '_diag_dir_ready', None)
    monkeypatch.setattr(server, 'video_clip_names', lambda: set())
    server.record_video_diag({'type': 'video_diag', 'kind': 'end', 'run': 'r1', 'at': AT})
    assert path.is_file()
    shutil.rmtree(path.parent)  # 稼働中にログフォルダが消された
    server.record_video_diag({'type': 'video_diag', 'kind': 'end', 'run': 'r1', 'at': AT + 1})
    assert path.is_file()
    assert [json.loads(line)['at'] for line in path.read_text(encoding='utf-8').splitlines()] == [AT + 1]
