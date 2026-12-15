import json

import server
import video_diag as vd
from fastapi.testclient import TestClient

CLIPS = {'腕組み→腕組み_話す2.mp4', '腕組み→待機.mp4'}
AT = 1_765_000_000_000


def test_start_keeps_only_the_unified_fields():
    row = vd.row({'type': 'video_diag', 'at': AT, 'kind': 'start', 'run': 'r1-abc',
                  'clips': ['腕組み→腕組み_話す2.mp4', '腕組み→待機.mp4']}, CLIPS)
    assert row == {'at': AT, 'kind': 'start', 'run': 'r1-abc', 'clips': ['腕組み→腕組み_話す2.mp4', '腕組み→待機.mp4']}


def test_anomaly_keeps_numbers_and_clip_names():
    row = vd.row({'type': 'video_diag', 'at': AT, 'kind': 'stall', 'run': 'r1', 'clip': '腕組み→待機.mp4',
                  'seconds': 0.3, 'stuckAt': 0.608, 'current': 1.147, 'planned': 1.44, 'next': '腕組み→待機.mp4'}, CLIPS)
    assert row == {'at': AT, 'kind': 'stall', 'run': 'r1', 'clip': '腕組み→待機.mp4', 'seconds': 0.3,
                   'stuckAt': 0.608, 'current': 1.147, 'planned': 1.44, 'next': '腕組み→待機.mp4'}
    lag = vd.row({'type': 'video_diag', 'at': AT, 'kind': 'frameLag', 'run': 'r1', 'clip': '腕組み→待機.mp4',
                  'seconds': 0.4, 'stalled': True, 'mediaTime': 0.7, 'dropped': 3, 'total': 120}, CLIPS)
    assert lag['stalled'] is True and lag['dropped'] == 3


def test_rejects_wrong_types_unknown_fields_paths_and_text():
    bad = [
        {'kind': 'start', 'run': 'r1', 'clips': ['../secret.mp4']},
        {'kind': 'start', 'run': 'r1', 'clips': ['C:/x/腕組み→待機.mp4']},
        {'kind': 'seek', 'run': 'r1', 'clip': '腕組み→待機.mp4', 'seconds': 'slow'},
        {'kind': 'seek', 'run': 'r1', 'clip': '腕組み→待機.mp4', 'seconds': True},
        {'kind': 'seek', 'run': 'r1', 'clip': '腕組み→待機.mp4', 'seconds': float('inf')},
        {'kind': 'seek', 'run': 'r1', 'clip': '腕組み→待機.mp4', 'seconds': 0.6, 'text': 'こんにちは'},
        {'kind': 'reload', 'run': 'r1'},
        {'kind': 'end', 'run': 'r' * 65},
        {'kind': 'end', 'run': 'こんにちは'},
        {'kind': 'start', 'run': 'r1', 'clips': ['腕組み→待機.mp4'] * 65},
        {'kind': 'end', 'run': 'r1', 'clips': ['腕組み→待機.mp4']},
    ]
    for event in bad:
        assert vd.row({'type': 'video_diag', 'at': AT, **event}, CLIPS) is None, event
    assert vd.row({'type': 'video_diag', 'at': 'now', 'kind': 'end', 'run': 'r1'}, CLIPS) is None
    assert vd.row({'type': 'video_diag', 'at': AT, 'kind': 'end', 'run': 'r1', 'reason': 'cancelled'}, CLIPS)['reason'] == 'cancelled'


def test_append_rotates_one_generation_at_the_limit(tmp_path):
    path = tmp_path / 'video-diagnostics.jsonl'
    for i in range(5):
        vd.append(path, {'at': AT + i, 'kind': 'end', 'run': 'r1'}, limit=100)
    lines = path.read_text(encoding='utf-8').splitlines()
    older = (tmp_path / 'video-diagnostics.jsonl.1').read_text(encoding='utf-8').splitlines()
    assert json.loads(lines[-1])['at'] == AT + 4
    assert len(lines) + len(older) <= 5 and path.stat().st_size <= 100
    assert not list(tmp_path.glob('*.2'))


def test_append_failure_does_not_raise(tmp_path):
    vd.append(tmp_path / 'missing' / 'x.jsonl', {'at': AT, 'kind': 'end', 'run': 'r1'})


def test_only_the_owner_tv_writes_diagnostics(tmp_path, monkeypatch):
    path = tmp_path / 'video-diagnostics.jsonl'
    monkeypatch.setattr(server, 'VIDEO_DIAG_PATH', path)
    monkeypatch.setattr(server, 'video_clip_names', lambda: CLIPS)
    headers = {'Origin': 'http://testserver'}
    event = {'type': 'video_diag', 'at': AT, 'kind': 'gap', 'run': 'r1', 'clip': '腕組み→待機.mp4', 'seconds': 0.3}
    with TestClient(server.app) as client:
        with client.websocket_connect('/ws', headers=headers) as owner:
            assert owner.receive_json()['owner'] is True
            with client.websocket_connect('/ws', headers=headers) as other:
                assert other.receive_json()['owner'] is False
                other.send_json({**event, 'run': 'other'})
                owner.send_json(event)
                owner.send_json({**event, 'seconds': 'bad'})
                owner.send_json({'type': 'ping'})
                assert owner.receive_json()['type'] == 'pong'
    rows = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()]
    assert rows == [{k: v for k, v in event.items() if k != 'type'}]


def test_stall_keeps_player_state_fields():
    fields = {'rate': 1.25, 'ahead': 0.4, 'ready': 2, 'network': 2, 'waits': 1, 'elements': 41,
              'paused': False, 'dropped': 3, 'total': 120}
    row = vd.row({'type': 'video_diag', 'at': AT, 'kind': 'stall', 'run': 'r1', 'clip': '腕組み→待機.mp4',
                  'seconds': 0.3, **fields}, CLIPS)
    assert row == {'at': AT, 'kind': 'stall', 'run': 'r1', 'clip': '腕組み→待機.mp4', 'seconds': 0.3, **fields}


def test_stall_rejects_wrong_types_of_player_state_fields():
    for key, value in (('rate', 'fast'), ('ahead', -1), ('ready', 2.5), ('waits', True), ('paused', 1), ('elements', -1)):
        assert vd.row({'type': 'video_diag', 'at': AT, 'kind': 'stall', 'run': 'r1', 'clip': '腕組み→待機.mp4',
                       'seconds': 0.3, key: value}, CLIPS) is None, key


def test_stall_keeps_trace_and_marks():
    trace = [[-0.5, 1.2, 1.3, 4, 1.25, 4], [0, 1.3, 1.8, 2, 1.4, 2]]
    marks = [[-0.8, 3, 0.512], [-0.05, 5, 1]]
    row = vd.row({'type': 'video_diag', 'at': AT, 'kind': 'stall', 'run': 'r1', 'clip': '腕組み→待機.mp4',
                  'seconds': 0.3, 'trace': trace, 'marks': marks}, CLIPS)
    assert row['trace'] == trace and row['marks'] == marks


def test_stall_rejects_wrong_trace_and_marks():
    bad = [('trace', [[0, 1, 1, 4, 1, 'x']]), ('trace', [[0, 1]] * 1), ('trace', [[0, 1, 1, 4, 1, 4]] * 400),
           ('marks', [[0, 3]]), ('marks', [[0, 3, float('nan')]]), ('marks', 'text'), ('trace', [[True, 1, 1, 4, 1, 4]])]
    for key, value in bad:
        assert vd.row({'type': 'video_diag', 'at': AT, 'kind': 'stall', 'run': 'r1', 'clip': '腕組み→待機.mp4',
                       'seconds': 0.3, key: value}, CLIPS) is None, (key, value)
