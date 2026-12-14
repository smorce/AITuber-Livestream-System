import asyncio
import errno
import os

import httpx
import pytest

from speech_runtime import SpeechRuntime


@pytest.fixture
def stubbed_speech_start(monkeypatch, tmp_path):
    real_client = httpx.AsyncClient
    runtime = SpeechRuntime({
        'executable': 'speech',
        'model': 'test-model',
        'base_url': 'http://127.0.0.1:17864',
    }, tmp_path / '.runtime')
    outputs = []

    class Process:
        returncode = None

        def terminate(self):
            self.returncode = 0

        async def wait(self):
            return self.returncode

    async def spawn(*args, stdout, stderr, **kwargs):
        assert stdout is stderr is runtime.log_file
        assert stdout.mode == 'ab'
        stdout.write(b'\x00\xff')
        outputs.append(stdout)
        return Process()

    def upstream(request):
        assert request.url.path == '/v1/models'
        return httpx.Response(200, json={
            'data': [{'id': 'test-model', 'speech': {'task': 'synthesis'}}],
        })

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kwargs: real_client(
        **kwargs, transport=httpx.MockTransport(upstream),
    ))

    def start_and_stop():
        async def run():
            try:
                await runtime.start('cpu')
            finally:
                await runtime.stop()
        asyncio.run(run())

    return runtime.runtime_dir, start_and_stop, outputs


@pytest.mark.parametrize(('size', 'has_backup', 'rotates'), [
    (None, False, False),
    (5 * 1024 * 1024 - 1, False, False),
    (5 * 1024 * 1024, False, True),
    (5 * 1024 * 1024 + 1, False, True),
    (5 * 1024 * 1024 + 1, True, True),
], ids=['missing', 'below-limit', 'at-limit', 'above-limit', 'replace-backup'])
def test_start_rotates_speech_log(stubbed_speech_start, size, has_backup, rotates):
    runtime_dir, start_and_stop, outputs = stubbed_speech_start
    log_path = runtime_dir / 'speech.log'
    backup_path = runtime_dir / 'speech.log.1'
    original = b'x' * (size or 0)
    if size is not None:
        runtime_dir.mkdir()
        log_path.write_bytes(original)
    if has_backup:
        backup_path.write_bytes(b'old backup')

    start_and_stop()

    assert len(outputs) == 1
    assert outputs[0].closed
    assert log_path.read_bytes() == (b'' if rotates else original) + b'\x00\xff'
    if rotates:
        assert backup_path.read_bytes() == original
        assert set(runtime_dir.iterdir()) == {log_path, backup_path}
    else:
        assert set(runtime_dir.iterdir()) == {log_path}


@pytest.mark.parametrize('operation', ['stat', 'replace'])
def test_start_appends_when_log_rotation_fails(stubbed_speech_start, monkeypatch, operation):
    runtime_dir, start_and_stop, outputs = stubbed_speech_start
    runtime_dir.mkdir()
    log_path = runtime_dir / 'speech.log'
    backup_path = runtime_dir / 'speech.log.1'
    original = b'x' * (5 * 1024 * 1024)
    log_path.write_bytes(original)
    backup_path.write_bytes(b'old backup')
    real_operation = getattr(os, operation)
    attempts = []

    def fail_for_speech_log(path, *args, **kwargs):
        if os.fspath(path) == os.fspath(log_path):
            attempts.append(path)
            raise PermissionError(errno.EACCES, 'Permission denied', path)
        return real_operation(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, operation, fail_for_speech_log)
        start_and_stop()

    assert len(attempts) == 1
    assert len(outputs) == 1
    assert log_path.read_bytes() == original + b'\x00\xff'
    assert backup_path.read_bytes() == b'old backup'


def test_start_propagates_log_open_failure(stubbed_speech_start):
    runtime_dir, start_and_stop, outputs = stubbed_speech_start
    log_path = runtime_dir / 'speech.log'
    log_path.mkdir(parents=True)

    with pytest.raises(OSError) as error:
        start_and_stop()

    assert error.value.filename == os.fspath(log_path)
    assert outputs == []


def test_catalog_alias_differs_from_server_model_id(monkeypatch, tmp_path):
    import speech_runtime
    from server import CONFIG
    real_client = httpx.AsyncClient
    def upstream(request):
        if request.url.path.endswith('/models'):
            return httpx.Response(200, json={'data':[{'id':'Irodori-TTS-v5-Small-MF','speech':{'task':'synthesis','device':'Vulkan0'}}]})
        import json
        assert json.loads(request.content)['model'] == 'Irodori-TTS-v5-Small-MF'
        return httpx.Response(200, content=b'wav')
    monkeypatch.setattr(speech_runtime.httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(upstream)))
    class Process:
        returncode = None
        def terminate(self):
            self.returncode = 0
        async def wait(self):
            return 0
    async def spawn(*args, **kwargs):
        return Process()
    monkeypatch.setattr(speech_runtime.asyncio, 'create_subprocess_exec', spawn)
    runtime = SpeechRuntime({**CONFIG['speech'], 'reference_audio': ''}, tmp_path)
    monkeypatch.setattr(runtime, 'executable', lambda:'speech')
    async def run():
        assert await asyncio.wait_for(runtime.synthesize('テスト'), 2) == b'wav'
        await runtime.stop()
    asyncio.run(run())


def test_gpu_failure_retries_cpu_once(monkeypatch, tmp_path):
    from server import CONFIG
    runtime = SpeechRuntime({**CONFIG['speech'], 'reference_audio': '', 'device': 'gpu'}, tmp_path)
    attempts = []
    async def start(device):
        attempts.append(device)
        if device == 'gpu':
            raise RuntimeError('Vulkan out of memory')
        runtime.device = device
        runtime.model_id = 'Irodori-TTS-v5-Small-MF'
    monkeypatch.setattr(runtime, 'start', start)
    real_client = httpx.AsyncClient
    import speech_runtime
    monkeypatch.setattr(speech_runtime.httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(lambda r: httpx.Response(200, content=b'cpu-wav'))))
    assert asyncio.run(runtime.synthesize('テスト')) == b'cpu-wav'
    assert attempts == ['gpu', 'cpu']


def test_reference_is_loaded_once_and_used_for_each_sentence(monkeypatch, tmp_path):
    import json
    import speech_runtime
    from server import CONFIG
    reference = tmp_path / '基準音声.wav'
    reference.write_bytes(b'reference-wav')
    config = {**CONFIG['speech'], 'reference_audio': reference.name}
    runtime = SpeechRuntime(config, tmp_path / '.runtime')
    commands, voices = [], []
    real_client = httpx.AsyncClient
    def upstream(request):
        if request.url.path.endswith('/models'):
            return httpx.Response(200, json={'data':[{'id':'Irodori-TTS-v5-Small-MF','speech':{'task':'synthesis','device':'Vulkan0'}}]})
        body = json.loads(request.content)
        voices.append(body['voice'])
        assert body['instructions'] == config['instructions']
        return httpx.Response(200, content=b'wav')
    monkeypatch.setattr(speech_runtime.httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(upstream)))
    class Process:
        returncode = None
        def terminate(self):
            self.returncode = 0
        async def wait(self):
            return 0
    async def spawn(*args, **kwargs):
        commands.append(args)
        return Process()
    monkeypatch.setattr(speech_runtime.asyncio, 'create_subprocess_exec', spawn)
    monkeypatch.setattr(runtime, 'executable', lambda:'speech')
    async def run():
        try:
            await runtime.synthesize('一文目です。')
            await runtime.synthesize('二文目です。')
        finally:
            await runtime.stop()
    asyncio.run(run())
    assert voices == ['reference', 'reference']
    assert len(commands) == 1
    assert commands[0][-2:] == ('--add-voice', 'reference=' + str(reference))


def test_missing_reference_does_not_fall_back_to_random_voice(tmp_path):
    import pytest
    from server import CONFIG
    runtime = SpeechRuntime({**CONFIG['speech'], 'reference_audio':'missing.wav'}, tmp_path / '.runtime')
    with pytest.raises(FileNotFoundError, match='Reference audio not found'):
        asyncio.run(runtime.synthesize('テスト'))


def test_executable_falls_back_to_current_install(monkeypatch, tmp_path):
    import speech_runtime
    installed = tmp_path / 'Programs/speech.cpp/current/speech.exe'
    installed.parent.mkdir(parents=True)
    installed.write_bytes(b'')
    monkeypatch.setenv('LOCALAPPDATA', str(tmp_path))
    monkeypatch.setattr(speech_runtime.shutil, 'which', lambda name: None)
    assert SpeechRuntime({}, tmp_path).executable() == str(installed)


def test_cpu_device_setting_skips_gpu(monkeypatch, tmp_path):
    from server import CONFIG
    runtime = SpeechRuntime({**CONFIG['speech'], 'reference_audio': '', 'device': 'cpu'}, tmp_path)
    attempts = []
    async def start(device):
        attempts.append(device)
        runtime.model_id = 'Irodori-TTS-v5-Small-MF'
    monkeypatch.setattr(runtime, 'start', start)
    real_client = httpx.AsyncClient
    import speech_runtime
    monkeypatch.setattr(speech_runtime.httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(lambda r: httpx.Response(200, content=b'cpu-wav'))))
    assert asyncio.run(runtime.synthesize('テスト')) == b'cpu-wav'
    assert attempts == ['cpu']


def test_duration_scale_is_sent_only_when_configured(monkeypatch, tmp_path):
    import json
    import speech_runtime
    from server import CONFIG
    bodies = []
    real_client = httpx.AsyncClient
    def upstream(request):
        bodies.append(json.loads(request.content))
        return httpx.Response(200, content=b'wav')
    monkeypatch.setattr(speech_runtime.httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(upstream)))
    for extra in ({'duration_scale': 0.8}, {}):
        config = {**CONFIG['speech'], 'reference_audio': '', 'device': 'cpu', **extra}
        config.pop('duration_scale', None) if not extra else None
        runtime = SpeechRuntime(config, tmp_path)
        async def start(device, runtime=runtime):
            runtime.device = device
            runtime.model_id = 'Irodori-TTS-v5-Small-MF'
        monkeypatch.setattr(runtime, 'start', start)
        asyncio.run(runtime.synthesize('テスト'))
    assert bodies[0]['duration_scale'] == 0.8
    assert 'duration_scale' not in bodies[1]
