import json

import pytest

from tools import build_avatar_videos as bv


def test_name_gives_start_and_end_keyframes():
    assert bv.parse_name('強調→胸に手.mp4') == ('強調', '胸に手')
    assert bv.parse_name('正面→正面_2.mp4') == ('正面', '正面')
    with pytest.raises(ValueError):
        bv.parse_name('強調.mp4')


def test_build_lists_clips_with_mouth_tracks_and_reuses_up_to_date_tracks(tmp_path):
    (tmp_path / 'clip_table.json').write_text(json.dumps({
        'home': '正面', 'keyframes': {'正面': [], '強調': ['emphasis']}, 'mouths': {'closed': '口/closed.png'}},
        ensure_ascii=False), encoding='utf-8')
    (tmp_path / '正面→強調.mp4').write_bytes(b'')
    (tmp_path / '強調→正面.mp4').write_bytes(b'')
    calls = []

    def analyze(video):
        calls.append(video.name)
        return {'fps': 24.0, 'frames': [[1, 2, 0, 1]] * 48}

    result, warnings = bv.build(tmp_path, analyze)
    assert sorted(calls) == ['強調→正面.mp4', '正面→強調.mp4']
    assert result['home'] == '正面' and result['mouths'] == {'closed': '口/closed.png'}
    clip = next(c for c in result['clips'] if c['file'] == '正面→強調.mp4')
    assert clip == {'file': '正面→強調.mp4', 'from': '正面', 'to': '強調', 'duration': 2.0, 'fps': 24.0,
                    'frames': [[1, 2, 0, 1]] * 48}
    assert warnings == []
    calls.clear()
    bv.build(tmp_path, analyze)
    assert calls == []


def test_build_warns_about_keyframes_missing_from_the_table(tmp_path):
    (tmp_path / 'clip_table.json').write_text(json.dumps({'home': '正面', 'keyframes': {'正面': []}}), encoding='utf-8')
    (tmp_path / '正面→感謝.mp4').write_bytes(b'')
    _, warnings = bv.build(tmp_path, lambda v: {'fps': 24.0, 'frames': [[0, 0, 0, 1]]})
    assert any('感謝' in w for w in warnings)


def test_untracked_lists_videos_without_an_up_to_date_track(tmp_path):
    import os
    for name in ['正面→強調.mp4', '強調→正面.mp4']:
        (tmp_path / name).write_bytes(b'')
    (tmp_path / '正面→強調.track.json').write_text('{}', encoding='utf-8')
    assert [v.name for v in bv.untracked(tmp_path)] == ['強調→正面.mp4']
    os.utime(tmp_path / '正面→強調.mp4', (2e9, 2e9))
    assert [v.name for v in bv.untracked(tmp_path)] == ['強調→正面.mp4', '正面→強調.mp4']


def _timed_folder(tmp_path, timing):
    (tmp_path / 'clip_table.json').write_text(json.dumps({
        'home': '正面', 'keyframes': {'正面': [], '照れ': ['shy']}, 'timing': timing}, ensure_ascii=False), encoding='utf-8')
    for name in ['正面→照れ.mp4', '照れ→照れ_話す2.mp4']:
        (tmp_path / name).write_bytes(b'')
    return lambda v: {'fps': 24.0, 'frames': [[0, 0, 0, 1]] * 100}


def test_build_turns_measured_frames_into_in_and_out_seconds(tmp_path):
    analyze = _timed_folder(tmp_path, {'照れ→照れ_話す2.mp4': {'in': 11, 'out': 76}, '正面→照れ.mp4': {'out': 65}})
    result, warnings = bv.build(tmp_path, analyze)
    clips = {c['file']: c for c in result['clips']}
    assert (clips['照れ→照れ_話す2.mp4']['in'], clips['照れ→照れ_話す2.mp4']['out']) == (0.4583, 3.2083)
    assert 'in' not in clips['正面→照れ.mp4'] and clips['正面→照れ.mp4']['out'] == 2.75
    assert 'timing' not in result and warnings == []


def test_build_rejects_frames_outside_the_clip_and_warns_about_unknown_files(tmp_path):
    analyze = _timed_folder(tmp_path, {'照れ→照れ_話す2.mp4': {'in': 11, 'out': 100}})
    with pytest.raises(ValueError, match='out of range'):
        bv.build(tmp_path, analyze)
    analyze = _timed_folder(tmp_path, {'照れ→照れ_話す2.mp4': {'in': 50, 'out': 40}})
    with pytest.raises(ValueError, match='out of range'):
        bv.build(tmp_path, analyze)
    analyze = _timed_folder(tmp_path, {'照れ→待機.mp4': {'out': 10}})
    _, warnings = bv.build(tmp_path, analyze)
    assert any('照れ→待機.mp4' in w for w in warnings)


def test_build_adds_measured_face_weights_when_present(tmp_path):
    analyze = _timed_folder(tmp_path, {})
    (tmp_path / '正面→照れ.face.json').write_text(json.dumps({'chin': '99', 'chest': '90'}), encoding='utf-8')
    result, _ = bv.build(tmp_path, analyze)
    clips = {c['file']: c for c in result['clips']}
    assert clips['正面→照れ.mp4']['face'] == {'chin': '99', 'chest': '90'}
    assert 'face' not in clips['照れ→照れ_話す2.mp4']
