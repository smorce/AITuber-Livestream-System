import json
import shutil

import numpy as np
import pytest
from PIL import Image

from tools import build_inbetweens as bi


def test_keyframe_file_name_gives_number_name_and_tag():
    assert bi.keyframe_info('00. 待機.png') == ('00', '待機', None)
    assert bi.keyframe_info('01. 身ぶり_wave：手を振る.jpeg') == ('01', '手を振る', 'wave')
    assert bi.keyframe_info('05. 身ぶり_hand_chest：胸に手.jpeg') == ('05', '胸に手', 'hand_chest')
    assert bi.keyframe_info('キーフレーム一覧表.png') is None


def test_keyframe_table_uses_number_00_as_home_and_keeps_mouths(tmp_path):
    for name in ['00. 待機.png', '01. 身ぶり_wave：手を振る.jpeg', '02. 身ぶり_deny：否定.jpeg', 'キーフレーム一覧表.png']:
        (tmp_path / name).write_bytes(b'')
    names, table = bi.keyframe_table(tmp_path, {'closed': '口/closed.png'})
    assert names == {'00': '待機', '01': '手を振る', '02': '否定'}
    assert table == {'home': '待機', 'keyframes': {'待機': [], '手を振る': ['wave'], '否定': ['deny']},
                     'mouths': {'closed': '口/closed.png'}}


def test_trim_drops_frames_still_matching_the_first_or_last_keyframe():
    # 各コマと最初・最後のコマとの差。差が threshold 以下のコマは止まっているとみなす。
    from_start = [0, .5, .6, .9, 3, 6, 9, 9, 9, 9]
    to_end = [9, 9, 9, 9, 6, 3, .9, .5, .2, 0]
    assert bi.trim(from_start, to_end, 1.0) == [0, 3, 4, 5, 6, 9]


def test_trim_keeps_both_keyframes_when_nothing_moves():
    assert bi.trim([0, .1, .1], [.1, .1, 0], 1.0) == [0, 2]


def test_trim_does_not_cross_when_motion_is_short():
    assert bi.trim([0, .5, 2, .5], [.5, 2, .5, 0], 1.0) == [0, 1, 2, 3]


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='ffmpeg がない')
def test_convert_writes_trimmed_clip_named_by_keyframes(tmp_path):
    source = tmp_path / '中割' / '00-start' / '00→01'
    source.mkdir(parents=True)
    values = [0, 0, 0, 60, 120, 180, 240, 240]
    for i, v in enumerate(values, 1):
        Image.fromarray(np.full((64, 64, 3), v, np.uint8)).save(source / f'{i:04d}.png')
    out = tmp_path / 'videos'
    written = bi.convert(tmp_path / '中割', out, {'00': '待機', '01': '手を振る'}, size=32)
    assert [p.name for p in written] == ['待機→手を振る.mp4']
    from tools import mouth_track
    frames = mouth_track.read_video(out / '待機→手を振る.mp4', 32)
    assert len(frames) == 7
    assert frames[0].mean() < 10 and frames[-1].mean() > 230
    # 中割より新しい動画は作り直さない
    assert bi.convert(tmp_path / '中割', out, {'00': '待機', '01': '手を振る'}, size=32) == []
