import io
import wave
import asyncio
import json

import httpx
import server

from fastapi.testclient import TestClient
from server import app, split_text, join_wavs, Hub

LLAMA_LLM = {'base_url': 'http://127.0.0.1:1067/v1', 'model': 'Qwen3.5-35B-A3B-GGUF-UD-MXFP4_MOE',
             'backend': 'llama_cpp', 'timeout_seconds': 180}


def test_split_long_japanese():
    parts = split_text('あ' * 300 + '。短文です。')
    assert all(len(p) <= 150 for p in parts)
    assert ''.join(parts) == 'あ' * 300 + '。短文です。'


def test_split_keeps_short_text_whole_and_cuts_long_text_at_sentence_ends():
    # 「、」や短い文ごとに別々に読ませると、モデルが余った時間を別の言葉で埋めてしまう。
    assert split_text('こ、怖くなんてないわよ！ ……ひゃあっ！？') == ['こ、怖くなんてないわよ！ ……ひゃあっ！？']
    long = 'これは説明の文です、少し長めに書いています。' * 8
    parts = split_text(long)
    assert len(parts) > 1 and ''.join(parts) == long
    assert all(len(p) <= 150 and p.endswith('。') for p in parts)


def test_wav_join():
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setparams((1, 2, 48000, 0, 'NONE', 'not compressed'))
        w.writeframes(b'\0\0' * 480)
    data = join_wavs([buf.getvalue(), buf.getvalue()])
    with wave.open(io.BytesIO(data)) as w:
        assert w.getnframes() == 960


def test_clear_invalidates_generation():
    h = Hub()
    h.audio['old'] = b'a'
    h.clear_state()
    assert h.generation == 1
    assert not h.audio


def test_speech_progress_and_failure_are_reported(monkeypatch):
    async def run():
        h = Hub()
        events = []
        finished = asyncio.Event()
        async def notify(event):
            events.append(event)
            if event.get('phase') in ('waiting', 'failed'):
                finished.set()
        monkeypatch.setattr(h, 'notify', notify)
        buf = io.BytesIO()
        with wave.open(buf, 'wb') as w:
            w.setparams((1, 2, 48000, 0, 'NONE', 'not compressed'))
            w.writeframes(b'\0\0' * 480)
        async def synthesize(text):
            if text == '失敗。':
                raise RuntimeError('Synthesis timeout')
            return buf.getvalue()
        monkeypatch.setattr(h.speech, 'synthesize', synthesize)
        await h.set_speech_status('one', 'queued', 0)
        h.reserved.add('one')
        h.jobs.put_nowait(('one', 0, '一' * 149 + '。二文。', False))  # 上限（SPEECH_CHUNK）を超えるので2回に分けて読む
        worker = asyncio.create_task(h.worker())
        try:
            await asyncio.wait_for(finished.wait(), 2)
            progress = [e for e in events if e.get('phase') == 'synthesizing']
            assert [e['completed'] for e in progress] == [1, 2]
            assert all(e['total'] == 2 for e in progress)
            assert h.speech_states['one']['phase'] == 'waiting'
            finished.clear()
            h.reserved.add('two')
            h.jobs.put_nowait(('two', 0, '失敗。', False))
            await asyncio.wait_for(finished.wait(), 2)
            assert h.speech_states['two']['phase'] == 'failed'
            assert 'Synthesis timeout' in h.speech_states['two']['message']
            h.clear_state()
            await h.set_speech_status('two', 'waiting', 0)
            assert not h.speech_states
        finally:
            worker.cancel()
            try:
                await worker
            except asyncio.CancelledError:
                pass
    asyncio.run(run())


def test_chat_monitor_receives_current_speech_snapshot():
    with TestClient(app) as client:
        with client.websocket_connect('/ws?role=chat', headers={'Origin':'http://testserver'}) as monitor:
            assert monitor.receive_json()['type'] == 'hello'
            snapshot = monitor.receive_json()
            assert snapshot == {'type':'speech_snapshot', 'generation':0, 'states':[], 'tv':{'connected':False, 'ready':False}}


def test_playback_status_includes_audio_end_and_failure_reason():
    headers = {'Origin':'http://testserver'}
    with TestClient(app) as client:
        with client.websocket_connect('/ws', headers=headers) as tv:
            tv.receive_json()
            with client.websocket_connect('/ws?role=chat', headers=headers) as monitor:
                monitor.receive_json()
                monitor.receive_json()
                server.hub.current = 'speech-id'
                for event, phase in [('started','playing'), ('audio_ended','finishing'), ('failed','failed')]:
                    tv.send_json({'type':event, 'id':'speech-id', 'generation':0, 'message':'Video decode failed'})
                    status = monitor.receive_json()
                    assert status['type'] == 'speech_status'
                    assert status['phase'] == phase
                assert status['message'] == 'Video decode failed'
                assert server.hub.current is None


def test_only_public_assets_served():
    with TestClient(app) as client:
        assert client.get('/').status_code == 200
        assert client.get('/server.py').status_code == 404
        assert client.get('/pyproject.toml').status_code == 404
        assert client.get('/web/playback-core.js').status_code == 200


def test_videos_bypass_browser_cache():
    # Chrome の HTTP キャッシュに Range 要求の動画が入ると ERR_CACHE_OPERATION_NOT_SUPPORTED で読み込みが失敗し、体の映像が止まる。
    from urllib.parse import quote
    with TestClient(app) as client:
        for path in [p for p in server.PUBLIC if p.endswith('.mp4')][:3]:
            url = '/' + quote(path, safe='/')
            assert client.get(url).headers.get('cache-control') == 'no-store'
            assert client.get(url, headers={'Range': 'bytes=0-15'}).headers.get('cache-control') == 'no-store'


def test_favicon_returns_no_content():
    with TestClient(app) as client:
        assert client.get('/favicon.ico').status_code == 204


def test_reject_cross_origin_clear():
    with TestClient(app) as client:
        assert client.post('/api/clear', headers={'Origin':'https://example.com'}).status_code == 403


def test_websocket_single_owner_and_clear():
    headers = {'Origin': 'http://testserver'}
    with TestClient(app) as client:
        with client.websocket_connect('/ws', headers=headers) as first:
            assert first.receive_json()['owner'] is True
            with client.websocket_connect('/ws', headers=headers) as second:
                assert second.receive_json()['owner'] is False
                first.send_json({'type':'ping'})
                assert first.receive_json()['type'] == 'pong'
                response = client.post('/api/clear')
                assert response.status_code == 200
                assert first.receive_json()['type'] == 'clear'
        with client.websocket_connect('/ws?preview=1', headers=headers) as preview:
            assert preview.receive_json()['owner'] is False


def test_reject_foreign_websocket():
    import pytest
    from starlette.websockets import WebSocketDisconnect
    with TestClient(app) as client:
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect('/ws', headers={'Origin':'https://example.com'}):
                pass


def test_play_claim_moves_idle_owner_but_never_interrupts_active_speech():
    headers = {'Origin': 'http://testserver'}
    with TestClient(app) as client:
        with client.websocket_connect('/ws', headers=headers) as first:
            assert first.receive_json()['owner']
            with client.websocket_connect('/ws', headers=headers) as second:
                assert not second.receive_json()['owner']
                second.send_json({'type':'claim'})
                assert first.receive_json() == {'type':'role', 'owner':False}
                assert second.receive_json() == {'type':'role', 'owner':True}
                second.send_json({'type':'ready', 'ready':True})
                second.send_json({'type':'ping'})
                assert second.receive_json()['type'] == 'pong'
                assert server.hub.ready
                first.send_json({'type':'ready', 'ready':False})
                first.send_json({'type':'ping'})
                assert first.receive_json()['type'] == 'pong'
                assert server.hub.ready
                server.hub.current = 'playing-id'
                first.send_json({'type':'claim'})
                denied = first.receive_json()
                assert denied['type'] == 'claim_denied'
                assert server.hub.current == 'playing-id'


def test_preview_cannot_claim_playback():
    with TestClient(app) as client:
        with client.websocket_connect('/ws?preview=1', headers={'Origin':'http://testserver'}) as preview:
            assert not preview.receive_json()['owner']
            preview.send_json({'type':'claim'})
            assert preview.receive_json()['type'] == 'claim_denied'


def test_llm_only_completed_content_is_queued(monkeypatch):
    monkeypatch.setitem(server.CONFIG, 'llm', LLAMA_LLM)
    real_client = httpx.AsyncClient
    async def synthesize(text):
        await asyncio.sleep(60)
    def upstream(request):
        if request.url.path.endswith('/models'):
            return httpx.Response(200, json={'data':[{'id':'test-model'}]})
        obj = json.loads(request.content)
        assert obj['model'] == server.CONFIG['llm']['model']
        assert obj['chat_template_kwargs'] == {'enable_thinking': False}
        finish = obj['messages'][-1]['content']
        events = [
            {'choices':[{'delta':{'reasoning_content':'PRIVATE THOUGHT'}}]},
            {'choices':[{'delta':{'content':'本文です。'}}]},
            {'choices':[{'delta':{},'finish_reason':'stop' if finish == 'truncated' else finish}], 'truncated':finish == 'truncated'},
        ]
        return httpx.Response(200, text=''.join(server.sse(e) for e in events)+'data: [DONE]\n\n')
    monkeypatch.setattr(server.httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(upstream)))
    with TestClient(app) as client:
        monkeypatch.setattr(server.hub.speech, 'synthesize', synthesize)
        for finish in ['length', 'truncated', 'stop']:
            r = client.post('/v1/chat/completions', json={'messages':[{'role':'user','content':finish}]})
            assert r.status_code == 200
            assert '本文です。' in r.text
            assert len(server.hub.reserved) == (1 if finish == 'stop' else 0)
        server.hub.reserved.update(str(i) for i in range(9))
        r = client.post('/v1/chat/completions', json={'messages':[{'role':'user','content':'stop'}]})
        assert 'Speech queue is full' in r.text
        assert len(server.hub.reserved) == 10
        assert client.post('/api/clear').status_code == 200
        assert not server.hub.reserved


def test_video_range_and_expiration(tmp_path):
    with TestClient(app) as client:
        path = tmp_path / 'ready.mp4'
        path.write_bytes(b'0123456789')
        server.hub.video['a' * 32] = path
        response = client.get('/api/video/' + 'a' * 32, headers={'Range': 'bytes=2-5'})
        assert response.status_code == 206
        assert response.content == b'2345'
        assert client.get('/api/video/unknown').status_code == 404
        server.hub.video.clear()
        assert client.get('/api/video/' + 'a' * 32).status_code == 404


def test_video_failure_keeps_audio_and_queue(monkeypatch):
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': False})
    async def run():
        h = Hub()
        finished = asyncio.Event()
        async def notify(event):
            if event.get('phase') == 'waiting':
                finished.set()
        monkeypatch.setattr(h, 'notify', notify)
        async def synthesize(text):
            from test_video_runtime import wav
            return wav()
        async def generate(ident, audio):
            raise RuntimeError('CUDA out of memory')
        monkeypatch.setattr(h.speech, 'synthesize', synthesize)
        monkeypatch.setattr(h.video_runtime, 'generate', generate)
        ident = 'a' * 32
        h.reserved.add(ident)
        h.jobs.put_nowait((ident, 0, '一文。', False))
        worker = asyncio.create_task(h.worker())
        try:
            await asyncio.wait_for(finished.wait(), 2)
            assert ident in h.audio and ident in h.reserved
            assert list(h.pending) == [ident]
            assert ident not in h.video
            assert 'CUDA out of memory' in h.speech_states[ident]['warning']
        finally:
            worker.cancel()
            try:
                await worker
            except asyncio.CancelledError:
                pass
    asyncio.run(run())


def test_avatar_reply_hides_gesture_tags_and_queues_segments(monkeypatch):
    monkeypatch.setitem(server.CONFIG, 'llm', LLAMA_LLM)
    real_client = httpx.AsyncClient
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'avatar/rose/manifest.json'})
    monkeypatch.setattr(server, 'avatar_gestures', lambda: ['deny', 'palm_up', 'emphasis'])
    seen = {}
    def upstream(request):
        if request.url.path.endswith('/models'):
            return httpx.Response(200, json={'data':[{'id':'test-model'}]})
        obj = json.loads(request.content)
        seen['messages'] = obj['messages']
        events = [{'choices':[{'delta':{'content':c}}]} for c in ['[de', 'ny]ちがう。', '[palm_up]説明す', 'るね。']]
        events.append({'choices':[{'delta':{},'finish_reason':'stop'}]})
        return httpx.Response(200, text=''.join(server.sse(e) for e in events)+'data: [DONE]\n\n')
    monkeypatch.setattr(server.httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(upstream)))
    with TestClient(app) as client:
        queued = []
        monkeypatch.setattr(server.hub.jobs, 'put_nowait', queued.append)
        r = client.post('/v1/chat/completions', json={'messages':[{'role':'user','content':'写真？'}]})
        assert r.status_code == 200
        shown = ''.join(json.loads(line[5:])['choices'][0]['delta'].get('content') or ''
                        for line in r.text.splitlines() if line.startswith('data: {'))
        assert shown == 'ちがう。説明するね。'
        assert seen['messages'][0]['role'] == 'system' and '[deny]' in seen['messages'][0]['content']
        assert seen['messages'][-1] == {'role':'user','content':'写真？'}
        (_, _, segments, fill), = queued
        assert fill is True
        assert segments == [{'text':'ちがう。','gesture':'deny'}, {'text':'説明するね。','gesture':'palm_up'}]


def test_avatar_worker_sends_gesture_anchors_without_video(monkeypatch):
    from test_avatar import wav
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'avatar/rose/manifest.json'})
    async def run():
        h = Hub()
        sent = []
        class Owner:
            async def send_json(self, event):
                sent.append(event)
        h.owner, h.ready = Owner(), True
        async def notify(event):
            pass
        monkeypatch.setattr(h, 'notify', notify)
        texts = []
        async def synthesize(text):
            texts.append(text)
            return wav([(0.1, 0), (0.9, 0.5)])
        async def generate(ident, audio):
            raise AssertionError('video must not be generated in avatar mode')
        monkeypatch.setattr(h.speech, 'synthesize', synthesize)
        monkeypatch.setattr(h.video_runtime, 'generate', generate)
        ident = 'b' * 32
        h.reserved.add(ident)
        h.jobs.put_nowait((ident, 0, [{'text':'はい。','gesture':None}, {'text':'ちがう。','gesture':'deny'}], False))
        worker = asyncio.create_task(h.worker())
        try:
            for _ in range(200):
                if sent:
                    break
                await asyncio.sleep(0.01)
            event, = sent
            assert event['mode'] == 'avatar'
            assert event['manifest'] == '/avatar/rose/manifest.json'
            assert event['gestures'][0]['gesture'] == 'deny'
            # 発話全体を1回で読ませ、身ぶりの時刻は声の区間の中で文字数の割合（はい=2文字 / 5文字）の位置
            assert texts == ['はい。ちがう。']
            assert abs(event['gestures'][0]['anchor'] - (0.1 + 0.9 * 2 / 5)) <= 0.011
        finally:
            worker.cancel()
            try:
                await worker
            except asyncio.CancelledError:
                pass
    asyncio.run(run())


CODEX_LLM = {'backend': 'codex', 'model': 'gpt-6-luna', 'reasoning_effort': 'low', 'timeout_seconds': 120}


def test_codex_command_uses_requested_model_and_effort(tmp_path):
    cmd = server.codex_command(CODEX_LLM, tmp_path, tmp_path / 'out.txt')
    assert cmd[1:5] == ['exec', '-m', 'gpt-6-luna', '-c'] and cmd[5] == 'model_reasoning_effort=low'
    assert {'--ephemeral', '--skip-git-repo-check'} <= set(cmd)
    assert cmd[cmd.index('-s') + 1] == 'read-only'
    assert cmd[cmd.index('-C') + 1] == str(tmp_path)
    assert cmd[cmd.index('-o') + 1] == str(tmp_path / 'out.txt')


def test_codex_prompt_contains_system_and_history():
    prompt = server.codex_prompt([
        {'role': 'system', 'content': '身ぶりの指示'},
        {'role': 'user', 'content': 'こんにちは'},
        {'role': 'assistant', 'content': 'なによ。', 'reasoning_content': 'PRIVATE'},
        {'role': 'user', 'content': [{'type': 'text', 'text': '調子は？'}]},
    ])
    assert '身ぶりの指示' in prompt
    assert prompt.index('こんにちは') < prompt.index('なによ。') < prompt.index('調子は？')
    assert 'PRIVATE' not in prompt
    assert prompt.rstrip().endswith('返答の本文だけを書いてください。')


def test_codex_backend_replies_through_chat_and_queues_segments(monkeypatch):
    monkeypatch.setitem(server.CONFIG, 'llm', CODEX_LLM)
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'avatar/rose/manifest.json'})
    monkeypatch.setattr(server, 'avatar_gestures', lambda: ['deny', 'palm_up', 'emphasis'])
    prompts = []
    async def run_codex(config, prompt):
        prompts.append(prompt)
        return '[deny]ちがうわよ。別に嬉しくないし。'
    monkeypatch.setattr(server, 'run_codex', run_codex)
    with TestClient(app) as client:
        queued = []
        monkeypatch.setattr(server.hub.jobs, 'put_nowait', queued.append)
        assert client.get('/v1/models').json()['data'][0]['id'] == 'gpt-6-luna'
        assert client.get('/health').json()['busy'] is False
        r = client.post('/v1/chat/completions', json={'messages':[{'role':'user','content':'やあ'}], 'enable_thinking': True})
        assert r.status_code == 200
        shown = ''.join(json.loads(line[5:])['choices'][0]['delta'].get('content') or ''
                        for line in r.text.splitlines() if line.startswith('data: {'))
        assert shown == 'ちがうわよ。別に嬉しくないし。'
        assert 'data: [DONE]' in r.text
        assert '[deny]' in prompts[0] and 'やあ' in prompts[0]
        (_, _, segments, fill), = queued
        assert fill is True
        assert segments == [{'text':'ちがうわよ。別に嬉しくないし。','gesture':'deny'}]


def test_codex_failure_is_reported_to_chat(monkeypatch):
    monkeypatch.setitem(server.CONFIG, 'llm', CODEX_LLM)
    async def run_codex(config, prompt):
        raise RuntimeError('codex exited with 1')
    monkeypatch.setattr(server, 'run_codex', run_codex)
    with TestClient(app) as client:
        r = client.post('/v1/chat/completions', json={'messages':[{'role':'user','content':'やあ'}]})
        assert 'codex exited with 1' in r.text
        assert not server.hub.reserved


def test_chat_disconnect_releases_llm_lock(monkeypatch):
    # 切れたあとの後始末が失敗すると、エラー文の送信で止まった stream がロックを持ったまま残り、次のチャットを受け付けなくなる。
    monkeypatch.setitem(server.CONFIG, 'llm', CODEX_LLM)
    monkeypatch.setattr(server, 'hub', server.Hub())
    async def run():
        started = asyncio.Event()
        async def run_codex(config, prompt):
            started.set()
            try:
                await asyncio.sleep(30)
            finally:
                raise PermissionError('reply file is in use')
        monkeypatch.setattr(server, 'run_codex', run_codex)
        body = json.dumps({'messages': [{'role': 'user', 'content': 'やあ'}]}).encode()
        requests = [{'type': 'http.request', 'body': body, 'more_body': False}]
        async def receive():
            if requests:
                return requests.pop()
            await started.wait()
            return {'type': 'http.disconnect'}
        async def send(message):
            await asyncio.sleep(0)
        scope = {'type': 'http', 'asgi': {'version': '3.0', 'spec_version': '2.3'}, 'http_version': '1.1', 'method': 'POST',
                 'scheme': 'http', 'path': '/v1/chat/completions', 'raw_path': b'/v1/chat/completions', 'query_string': b'',
                 'headers': [(b'host', b'127.0.0.1')], 'client': ('127.0.0.1', 1), 'server': ('127.0.0.1', 80)}
        await asyncio.wait_for(app(scope, receive, send), 10)
        assert started.is_set()
        assert not server.hub.llm_lock.locked()
        assert server.hub.llm_task is None
    asyncio.run(run())


def test_run_codex_kills_process_tree_when_client_disconnects(tmp_path, monkeypatch):
    # 本物の codex と同じく、起動したプロセスの子が返答を書く。anyio の中断は後始末の await も中断し続ける。
    import sys
    import anyio
    marker, ready = tmp_path / 'survived', tmp_path / 'ready'
    grandchild = tmp_path / 'grandchild.py'
    grandchild.write_text(
        'import sys, time, pathlib\n'
        'reply = open(sys.argv[1], "w")\n'
        'pathlib.Path(sys.argv[2]).touch()\n'
        'time.sleep(3)\n'
        'pathlib.Path(sys.argv[3]).touch()\n', encoding='utf-8')
    child = tmp_path / 'child.py'
    child.write_text('import subprocess, sys\nsubprocess.call([sys.executable, *sys.argv[1:]])\n', encoding='utf-8')
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'codex_command', lambda config, workdir, output: [
        sys.executable, str(child), str(grandchild), str(output), str(ready), str(marker)])
    async def run():
        async with anyio.create_task_group() as group:
            group.start_soon(server.run_codex, CODEX_LLM, 'やあ')
            with anyio.fail_after(10):
                while not ready.exists():
                    await anyio.sleep(.05)
            group.cancel_scope.cancel()
        await asyncio.sleep(3.5)
    asyncio.run(run())
    assert not marker.exists()
    assert list((tmp_path / '.runtime/codex-llm').iterdir()) == []


PRESETS = [{'label': '否定', 'text': '[deny]違うわよ。[emphasis]大事なのはここ。'},
           {'label': 'あいさつ', 'text': 'こんばんは。'}]


def test_presets_are_listed_without_tags(monkeypatch):
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'avatar/rose/manifest.json', 'presets': PRESETS})
    monkeypatch.setattr(server, 'avatar_gestures', lambda: ['deny', 'palm_up', 'emphasis'])
    with TestClient(app) as client:
        assert client.get('/api/presets').json() == [
            {'label': '否定', 'text': '違うわよ。大事なのはここ。'}, {'label': 'あいさつ', 'text': 'こんばんは。'}]


def test_preset_is_queued_without_llm(monkeypatch):
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'avatar/rose/manifest.json', 'presets': PRESETS})
    monkeypatch.setattr(server, 'avatar_gestures', lambda: ['deny', 'palm_up', 'emphasis'])
    async def no_llm(*args):
        raise AssertionError('preset must not call the LLM')
    monkeypatch.setattr(server, 'run_codex', no_llm)
    with TestClient(app) as client:
        queued = []
        monkeypatch.setattr(server.hub.jobs, 'put_nowait', queued.append)
        r = client.post('/api/presets/0')
        assert r.status_code == 200
        (ident, generation, segments, fill), = queued
        assert fill is False  # 定型文は書いた身ぶりのまま
        assert r.json() == {'id': ident, 'text': '違うわよ。大事なのはここ。'}
        assert generation == server.hub.generation and ident in server.hub.reserved
        assert segments == [{'text': '違うわよ。', 'gesture': 'deny'}, {'text': '大事なのはここ。', 'gesture': 'emphasis'}]
        assert client.post('/api/presets/9').status_code == 404
        assert client.post('/api/presets/0', headers={'Origin': 'https://example.com'}).status_code == 403


def test_preset_without_avatar_queues_plain_text(monkeypatch):
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': False, 'presets': PRESETS})
    with TestClient(app) as client:
        queued = []
        monkeypatch.setattr(server.hub.jobs, 'put_nowait', queued.append)
        assert client.post('/api/presets/0').status_code == 200
        (_, _, text, _), = queued
        assert text == '違うわよ。大事なのはここ。'


def test_avatar_gestures_come_from_keyframes_when_videos_are_set(tmp_path, monkeypatch):
    (tmp_path / 'videos').mkdir()
    (tmp_path / 'manifest.json').write_text(json.dumps({'tags': {'deny': ['deny']}, 'videos': 'videos/videos.json'}), encoding='utf-8')
    (tmp_path / 'videos/videos.json').write_text(json.dumps(
        {'home': '正面', 'keyframes': {'正面': [], '強調': ['emphasis'], '胸に手': ['hand_chest', 'emphasis']}}), encoding='utf-8')
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'manifest.json'})
    assert server.avatar_gestures() == ['emphasis', 'hand_chest']
    (tmp_path / 'videos/videos.json').unlink()
    assert server.avatar_gestures() == ['deny']


def test_avatar_worker_fills_gestures_for_long_llm_replies_only(monkeypatch):
    from test_avatar import wav, LONG
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'avatar/rose/manifest.json'})
    monkeypatch.setattr(server, 'avatar_gestures', lambda: ['deny', 'palm_up', 'emphasis', 'hand_chest', 'think'])
    async def run():
        h = Hub()
        sent = []
        class Owner:
            async def send_json(self, event):
                sent.append(event)
        h.owner, h.ready = Owner(), True
        async def notify(event):
            pass
        monkeypatch.setattr(h, 'notify', notify)
        async def synthesize(text):
            return wav([(len(text) / 7.5, 0.5)], rate=8000)  # 1秒に7.5文字ほどの声
        monkeypatch.setattr(h.speech, 'synthesize', synthesize)
        for ident, fill in (('c' * 32, True), ('d' * 32, False)):
            h.reserved.add(ident)
            h.jobs.put_nowait((ident, 0, [{'text': LONG, 'gesture': None}], fill))
        worker = asyncio.create_task(h.worker())
        try:
            for _ in range(500):
                if len(h.gestures) == 2:
                    break
                await asyncio.sleep(0.01)
            filled = h.gestures['c' * 32]
            assert len({g['gesture'] for g in filled}) >= 3
            assert all(b['anchor'] - a['anchor'] >= 2.9 for a, b in zip(filled, filled[1:]))
            assert h.gestures['d' * 32] == []  # 定型文（fill=False）には補わない
        finally:
            worker.cancel()
            try:
                await worker
            except asyncio.CancelledError:
                pass
    asyncio.run(run())


def test_avatar_reply_hides_alternative_tags_and_sends_spare_candidates(monkeypatch):
    from test_avatar import wav
    monkeypatch.setitem(server.CONFIG, 'llm', LLAMA_LLM)
    real_client = httpx.AsyncClient
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'avatar/rose/manifest.json'})
    monkeypatch.setattr(server, 'avatar_gestures', lambda: ['deny', 'palm_up', 'smile'])
    seen = {}
    def upstream(request):
        if request.url.path.endswith('/models'):
            return httpx.Response(200, json={'data':[{'id':'test-model'}]})
        seen['messages'] = json.loads(request.content)['messages']
        events = [{'choices':[{'delta':{'content':c}}]} for c in ['[deny]ちがう。', '[alt_sm', 'ile][alt_wave]', '[alt_deny]']]
        events.append({'choices':[{'delta':{},'finish_reason':'stop'}]})
        return httpx.Response(200, text=''.join(server.sse(e) for e in events)+'data: [DONE]\n\n')
    monkeypatch.setattr(server.httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(upstream)))
    with TestClient(app) as client:
        queued = []
        monkeypatch.setattr(server.hub.jobs, 'put_nowait', queued.append)
        r = client.post('/v1/chat/completions', json={'messages':[{'role':'user','content':'写真？'}]})
        shown = ''.join(json.loads(line[5:])['choices'][0]['delta'].get('content') or ''
                        for line in r.text.splitlines() if line.startswith('data: {'))
        assert shown == 'ちがう。'
        assert '[alt_palm_up][alt_smile]' in seen['messages'][0]['content']
        (_, _, segments, _), = queued
        assert segments == [{'text':'ちがう。','gesture':'deny','candidates':['smile','deny']}]
    anchors = server.text_anchors(segments, [('ちがう。', wav([(1.0, 0.5)]))])
    assert anchors == [{'gesture': 'deny', 'anchor': anchors[0]['anchor'], 'candidates': ['smile']}]


def test_mora_worker_opt_in(monkeypatch):
    from test_avatar import wav
    monkeypatch.setitem(server.CONFIG, 'avatar', {'enabled': True, 'manifest': 'avatar/rose/manifest.json',
                                                 'mora_lipsync': True})
    expected = [['ma', .1, .25]]
    monkeypatch.setattr(server, 'plan_moras', lambda chunks: expected if chunks[0][0] == 'ま' else [])
    async def run():
        h = Hub()
        sent = asyncio.Queue()

        class Owner:
            async def send_json(self, event):
                await sent.put(event)

        async def synthesize(text):
            return wav([(.1, 0), (.15, .5)])

        h.owner, h.ready = Owner(), True
        monkeypatch.setattr(h.speech, 'synthesize', synthesize)
        h.jobs.put_nowait(('test', 0, 'ま', False))
        worker = asyncio.create_task(h.worker())
        try:
            event = await asyncio.wait_for(sent.get(), timeout=2)
            assert event['moras'] == expected
            h.release_current('test')
            assert not h.moras
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

    asyncio.run(run())
