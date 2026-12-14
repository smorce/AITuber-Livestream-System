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
        self.outbox = asyncio.Queue()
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
        self.outbox.put_nowait(data)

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


# 第3便の競合を、削除や送信の待機点で止めて検証する。

async def _sent(ws, kind):
    async with asyncio.timeout(5):
        while (event := await ws.outbox.get())['type'] != kind:
            pass
    return event


async def _connect(query=None):
    ws = FakeWebSocket(query)
    task = asyncio.create_task(server.websocket(ws))
    await _sent(ws, 'hello')
    return ws, task


async def _flush(ws):
    ws.inbox.put_nowait({'type': 'ping'})
    await _sent(ws, 'pong')


def _pause_send(monkeypatch, ws, matches):
    entered, release = asyncio.Event(), asyncio.Event()
    send = ws.send_json

    async def send_json(event):
        if matches(event):
            entered.set()
            await release.wait()
        await send(event)

    monkeypatch.setattr(ws, 'send_json', send_json)
    return entered, release


def _new_race_hub(monkeypatch):
    hub = Hub()
    monkeypatch.setattr(server, 'hub', hub)
    monkeypatch.setattr(hub.video_runtime, 'cleanup', lambda ident: None)
    return hub


def _pending_video(hub, ident):
    hub.pending.append(ident)
    hub.audio[ident] = b'audio'
    hub.video[ident] = Path(ident + '.mp4')
    hub.reserved.add(ident)


def _assert_active_video(hub, ident, phase):
    assert hub.current == ident
    assert hub.audio[ident] == b'audio'
    assert hub.video[ident] == Path(ident + '.mp4')
    assert ident in hub.reserved
    assert hub.speech_states[ident]['phase'] == phase


def _chat_rows(ws):
    # チャットは snapshot で表示を全消去し、同じ世代の状態だけを表示する。
    states = {}
    generation = 0
    for event in ws.sent:
        if event['type'] == 'speech_snapshot':
            generation = event['generation']
            states = {state['id']: state['phase'] for state in event['states']}
        if event['type'] == 'speech_status' and event['generation'] == generation:
            states[event['id']] = event['phase']
    return states


@pytest.mark.parametrize('second_clear', [False, True])
def test_clear_notifies_before_delivery_during_video_cleanup(monkeypatch, second_clear):
    async def run():
        hub = _new_race_hub(monkeypatch)
        cleanup, started, release, calls = _blocking_cleanup()
        monkeypatch.setattr(hub.video_runtime, 'cleanup', cleanup)
        tv, _ = await _connect()
        chat, _ = await _connect({'role': 'chat'})
        _pending_video(hub, 'old')
        tv.inbox.put_nowait({'type': 'ready', 'ready': True})
        await _sent(tv, 'utterance')

        clearing = asyncio.create_task(server.clear())
        try:
            assert await asyncio.to_thread(started.wait, 5)
            if second_clear:
                assert await server.clear() == {'generation': 2}
            generation = 2 if second_clear else 1
            _pending_video(hub, 'new')
            await hub.dispatch()
            assert (await _sent(tv, 'utterance'))['id'] == 'new'
            tv.inbox.put_nowait({'type': 'started', 'id': 'new', 'generation': generation})
            await _flush(tv)
        finally:
            release.set()
        assert await clearing == {'generation': generation}

        sequence = [(event['type'], event['generation']) for event in tv.sent
                    if event['type'] in ('clear', 'utterance')]
        assert sequence == [('utterance', 0), *[('clear', n) for n in range(1, generation + 1)],
                            ('utterance', generation)]
        assert [event['generation'] for event in chat.sent
                if event['type'] == 'speech_snapshot'] == list(range(generation + 1))
        assert _chat_rows(chat) == {'new': 'playing'}
        _assert_active_video(hub, 'new', 'playing')
        assert calls == ['old']

    asyncio.run(run())


def test_clear_notifications_and_delivery_stay_ordered_during_send(monkeypatch):
    async def run():
        hub = _new_race_hub(monkeypatch)
        tv, _ = await _connect()
        chat, _ = await _connect({'role': 'chat'})
        entered, release = _pause_send(
            monkeypatch, chat, lambda e: e['type'] == 'speech_snapshot' and e['generation'] == 1)
        tv.inbox.put_nowait({'type': 'ready', 'ready': True})
        await _flush(tv)

        first = asyncio.create_task(server.clear())
        await asyncio.wait_for(entered.wait(), 5)
        second_started = asyncio.Event()

        async def clear_again():
            second_started.set()
            return await server.clear()

        second = asyncio.create_task(clear_again())
        try:
            await second_started.wait()
            assert hub.generation == 1
        finally:
            release.set()
        assert await first == {'generation': 1}
        assert await second == {'generation': 2}
        _pending_video(hub, 'new')
        await hub.dispatch()
        assert [e['generation'] for e in chat.sent if e['type'] == 'speech_snapshot'] == [0, 1, 2]
        assert [(e['type'], e['generation']) for e in tv.sent if e['type'] in ('clear', 'utterance')] == [
            ('clear', 1), ('clear', 2), ('utterance', 2)]

    asyncio.run(run())


def test_new_delivery_waits_for_clear_snapshot(monkeypatch):
    async def run():
        hub = _new_race_hub(monkeypatch)
        tv, _ = await _connect()
        chat, _ = await _connect({'role': 'chat'})
        entered, release = _pause_send(
            monkeypatch, chat, lambda e: e['type'] == 'speech_snapshot' and e['generation'] == 1)
        hub.ready = True
        clearing = asyncio.create_task(server.clear())
        await asyncio.wait_for(entered.wait(), 5)
        _pending_video(hub, 'new')
        dispatching = asyncio.Event()

        async def dispatch():
            dispatching.set()
            await hub.dispatch()

        delivery = asyncio.create_task(dispatch())
        try:
            await dispatching.wait()
            assert all(e['type'] != 'utterance' for e in tv.sent)
        finally:
            release.set()
        await clearing
        await delivery
        assert (await _sent(tv, 'utterance'))['id'] == 'new'
        assert _chat_rows(chat) == {'new': 'preparing_playback'}

    asyncio.run(run())


def test_claim_waits_for_clear_and_synchronizes_new_owner(monkeypatch):
    async def run():
        hub = _new_race_hub(monkeypatch)
        cleaned = []
        monkeypatch.setattr(hub.video_runtime, 'cleanup', cleaned.append)
        old, _ = await _connect()
        new, _ = await _connect()
        chat, _ = await _connect({'role': 'chat'})
        assert (old.sent[0]['generation'], old.sent[0]['owner']) == (0, True)
        assert (new.sent[0]['generation'], new.sent[0]['owner']) == (0, False)
        old.inbox.put_nowait({'type': 'ready', 'ready': True})
        await _flush(old)

        clear_entered, clear_release = _pause_send(monkeypatch, old, lambda e: e['type'] == 'clear')
        snapshot_entered, snapshot_release = _pause_send(
            monkeypatch, chat, lambda e: e['type'] == 'speech_snapshot' and e['generation'] == 1)
        role_entered, role_release = _pause_send(monkeypatch, new, lambda e: e['type'] == 'role')
        claim_received = asyncio.Event()
        receive = new.receive_json

        async def receive_json():
            event = await receive()
            if event['type'] == 'claim':
                claim_received.set()
            return event

        monkeypatch.setattr(new, 'receive_json', receive_json)
        await _flush(new)
        clearing = asyncio.create_task(server.clear())
        try:
            await asyncio.wait_for(clear_entered.wait(), 5)
            new.inbox.put_nowait({'type': 'claim'})
            await asyncio.wait_for(claim_received.wait(), 5)
            assert hub.owner is old
            assert not role_entered.is_set()
            assert [e['type'] for e in new.sent] == ['hello', 'pong']

            clear_release.set()
            await asyncio.wait_for(snapshot_entered.wait(), 5)
            assert hub.owner is old
            assert not role_entered.is_set()
            assert [e['type'] for e in new.sent] == ['hello', 'pong']
            assert (await _sent(old, 'clear'))['generation'] == 1
            _pending_video(hub, 'new')
            hub.gestures['new'] = []
            snapshot_release.set()
            await asyncio.wait_for(role_entered.wait(), 5)
            assert chat.sent[-1]['type'] == 'speech_snapshot'
            assert chat.sent[-1]['generation'] == 1 and chat.sent[-1]['states'] == []
            assert old.sent[-1] == {'type': 'role', 'owner': False}
            assert new.sent[-1] == {'type': 'clear', 'generation': 1}
            assert not hub.ready and hub.current is None
        finally:
            clear_release.set()
            snapshot_release.set()
            role_release.set()
        assert await clearing == {'generation': 1}
        assert await _sent(new, 'role') == {'type': 'role', 'owner': True}
        await hub.dispatch()
        assert hub.owner is new and not hub.ready and hub.current is None
        assert [e['type'] for e in new.sent] == ['hello', 'pong', 'clear', 'role']

        new.inbox.put_nowait({'type': 'ready', 'ready': True})
        utterance = await _sent(new, 'utterance')
        assert (utterance['id'], utterance['generation']) == ('new', 1)
        _assert_active_video(hub, 'new', 'preparing_playback')
        new.inbox.put_nowait({'type': 'ended', 'id': 'new', 'generation': 1})
        await _flush(new)
        assert hub.current is None and cleaned == ['new']
        assert not (hub.audio or hub.video or hub.gestures or hub.reserved)
        assert _chat_rows(chat) == {'new': 'completed'}

    asyncio.run(run())


def test_claim_reuses_the_generation_already_sent_to_each_tv(monkeypatch):
    async def run():
        hub = _new_race_hub(monkeypatch)
        first, _ = await _connect()
        await server.clear()
        second, _ = await _connect()
        chat, _ = await _connect({'role': 'chat'})

        chat.inbox.put_nowait({'type': 'claim'})
        assert (await _sent(chat, 'claim_denied'))['message'] == 'Preview cannot play audio'

        for ws, previous in ((second, first), (first, second)):
            ws.inbox.put_nowait({'type': 'claim'})
            assert await _sent(ws, 'role') == {'type': 'role', 'owner': True}
            assert hub.owner is ws
            assert await _sent(previous, 'role') == {'type': 'role', 'owner': False}
        first.inbox.put_nowait({'type': 'ready', 'ready': True})
        await _flush(first)
        first.inbox.put_nowait({'type': 'claim'})
        assert await _sent(first, 'role') == {'type': 'role', 'owner': True}
        assert hub.owner is first and hub.ready
        assert [e['generation'] for e in first.sent if e['type'] == 'clear'] == [1]
        assert all(e['type'] != 'clear' for e in second.sent)

    asyncio.run(run())


@pytest.mark.parametrize('failed_send', ['demotion', 'clear', 'approval'])
def test_claim_send_failure_leaves_delivery_recoverable(monkeypatch, failed_send):
    async def run():
        hub = _new_race_hub(monkeypatch)
        old, _ = await _connect()
        new, new_task = await _connect()
        await server.clear()
        old.inbox.put_nowait({'type': 'ready', 'ready': True})
        await _flush(old)
        _pending_video(hub, 'new')
        ws = old if failed_send == 'demotion' else new
        send = ws.send_json
        kind = 'clear' if failed_send == 'clear' else 'role'

        async def send_json(event):
            if event['type'] == kind:
                raise OSError('WebSocket send failed')
            await send(event)

        monkeypatch.setattr(ws, 'send_json', send_json)
        new.inbox.put_nowait({'type': 'claim'})
        if failed_send == 'demotion':
            assert await _sent(new, 'role') == {'type': 'role', 'owner': True}
            assert new.sent[-2] == {'type': 'clear', 'generation': 1}
            target = new
        else:
            await asyncio.wait_for(new_task, 5)
            assert hub.owner is None
            assert all(e['type'] != 'role' for e in new.sent)
            assert [e['generation'] for e in new.sent if e['type'] == 'clear'] == (
                [1] if failed_send == 'approval' else [])
            target, _ = await _connect()

        assert hub.owner is target and not hub.ready and hub.current is None
        assert not hub.delivery_lock.locked()
        target.inbox.put_nowait({'type': 'ready', 'ready': True})
        utterance = await _sent(target, 'utterance')
        assert (utterance['id'], utterance['generation']) == ('new', 1)

    asyncio.run(run())


def test_clear_waits_for_utterance_already_in_send(monkeypatch):
    async def run():
        hub = _new_race_hub(monkeypatch)
        tv, _ = await _connect()
        entered, release = _pause_send(monkeypatch, tv, lambda e: e['type'] == 'utterance')
        hub.ready = True
        _pending_video(hub, 'old')
        hub.video.pop('old')
        delivery = asyncio.create_task(hub.dispatch())
        await asyncio.wait_for(entered.wait(), 5)
        clearing = asyncio.Event()

        async def clear():
            clearing.set()
            return await server.clear()

        clear_task = asyncio.create_task(clear())
        try:
            await clearing.wait()
            assert all(e['type'] != 'clear' for e in tv.sent)
        finally:
            release.set()
        await delivery
        assert await clear_task == {'generation': 1}
        assert [(e['type'], e['generation']) for e in tv.sent if e['type'] in ('clear', 'utterance')] == [
            ('utterance', 0), ('clear', 1)]

    asyncio.run(run())


@pytest.mark.parametrize('role, kind', [('tv', 'hello'), ('chat', 'speech_snapshot')])
def test_clear_preserves_generation_during_initial_send(monkeypatch, role, kind):
    async def run():
        _new_race_hub(monkeypatch)
        ws = FakeWebSocket({'role': role})
        entered, release = _pause_send(monkeypatch, ws, lambda e: e['type'] == kind and e['generation'] == 0)
        asyncio.create_task(server.websocket(ws))
        await asyncio.wait_for(entered.wait(), 5)
        clearing = asyncio.Event()

        async def clear():
            clearing.set()
            return await server.clear()

        clear_task = asyncio.create_task(clear())
        await clearing.wait()
        release.set()
        await clear_task
        await _sent(ws, kind)
        if role == 'chat':
            await _flush(ws)
        queued = [e['generation'] for e in ws.sent if 'generation' in e]
        assert queued[-1] == 1
        assert queued == sorted(queued)

    asyncio.run(run())


@pytest.mark.parametrize('interrupt', ['clear', 'disconnect'])
def test_dispatch_rechecks_utterance_after_status_notification(monkeypatch, interrupt):
    async def run():
        hub = _new_race_hub(monkeypatch)
        tv, tv_task = await _connect()
        chat, _ = await _connect({'role': 'chat'})
        entered, release = _pause_send(
            monkeypatch, chat, lambda e: e['type'] == 'speech_status' and e['phase'] == 'preparing_playback')
        _pending_video(hub, 'old')
        hub.ready = True
        old_delivery = asyncio.create_task(hub.dispatch())
        await asyncio.wait_for(entered.wait(), 5)
        try:
            if interrupt == 'clear':
                await server.clear()
            else:
                tv.inbox.put_nowait(WebSocketDisconnect(1006))
                await asyncio.wait_for(tv_task, 5)
        finally:
            release.set()
        await old_delivery
        assert all(e['type'] != 'utterance' for e in tv.sent)

    asyncio.run(run())


def test_failed_hello_cannot_release_disconnecting_owners_utterance(monkeypatch):
    async def run():
        hub = _new_race_hub(monkeypatch)
        cleanup, started, release, calls = _blocking_cleanup()
        monkeypatch.setattr(hub.video_runtime, 'cleanup', cleanup)
        old, old_task = await _connect()
        _pending_video(hub, 'old')
        old.inbox.put_nowait({'type': 'ready', 'ready': True})
        await _sent(old, 'utterance')
        old.inbox.put_nowait({'type': 'started', 'id': 'old', 'generation': 0})
        await _flush(old)

        old.inbox.put_nowait(WebSocketDisconnect(1006))
        try:
            assert await asyncio.to_thread(started.wait, 5)
            before = (hub.speech_states['old'].copy(), hub.audio.copy(),
                      hub.video.copy(), hub.gestures.copy(), hub.reserved.copy())
            await server.websocket(FakeWebSocket(fail_send=True))
            assert (hub.speech_states['old'], hub.audio, hub.video,
                    hub.gestures, hub.reserved) == before
            assert hub.current is None and hub.owner is None and not hub.ready
            new, _ = await _connect()
            _pending_video(hub, 'new')
            new.inbox.put_nowait({'type': 'ready', 'ready': True})
            assert (await _sent(new, 'utterance'))['id'] == 'new'
        finally:
            release.set()
        await old_task
        assert calls == ['old']
        assert hub.speech_states['old']['phase'] == 'failed'
        _assert_active_video(hub, 'new', 'preparing_playback')

    asyncio.run(run())


@pytest.mark.parametrize('terminal, phase', [('ended', 'completed'), ('failed', 'failed'), ('cancelled', 'cancelled')])
@pytest.mark.parametrize('wait_at', ['cleanup', 'notification'])
def test_terminal_event_does_not_release_next_utterance(monkeypatch, terminal, phase, wait_at):
    async def run():
        hub = _new_race_hub(monkeypatch)
        tv, _ = await _connect()
        chat, _ = await _connect({'role': 'chat'})
        if wait_at == 'cleanup':
            cleanup, entered, release, calls = _blocking_cleanup()
        else:
            calls = []
            cleanup = calls.append
            entered, release = _pause_send(monkeypatch, chat, lambda e: e.get('phase') == phase)
        monkeypatch.setattr(hub.video_runtime, 'cleanup', cleanup)
        _pending_video(hub, 'old')
        tv.inbox.put_nowait({'type': 'ready', 'ready': True})
        await _sent(tv, 'utterance')

        tv.inbox.put_nowait({'type': terminal, 'id': 'old', 'generation': 0})
        try:
            if wait_at == 'cleanup':
                assert await asyncio.to_thread(entered.wait, 5)
            else:
                await asyncio.wait_for(entered.wait(), 5)
            await server.clear()
            _pending_video(hub, 'new')
            await hub.dispatch()
            assert (await _sent(tv, 'utterance'))['id'] == 'new'
        finally:
            release.set()
        await _flush(tv)
        assert calls == ['old']
        _assert_active_video(hub, 'new', 'preparing_playback')
        assert _chat_rows(chat) == {'new': 'preparing_playback'}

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
