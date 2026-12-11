import json

import numpy as np

from tools.transition_report import check_sequence, write_report


def scene():
    """正面（白地に横線）と完成形（右側に腕の代わりの灰色の四角）、その間のコマ。"""
    front = np.full((80, 100, 3), 230.0)
    front[39:42, :] = 30
    pose = front.copy()
    pose[50:70, 60:90] = 120
    middle = front.copy()
    middle[55:70, 60:90] = 120
    mask = np.zeros((80, 100))
    mask[:, 50:] = 1
    return front, pose, [front.copy(), middle, pose.copy()], [mask] * 3


def test_clean_sequence_passes():
    front, pose, frames, masks = scene()
    result = check_sequence(front, pose, frames, masks)
    assert result['verdict'] == 'ok', result['reasons']


def test_step_in_a_frame_fails_and_is_listed():
    front, pose, frames, masks = scene()
    frames[1][39:42, 50:] = 230
    frames[1][43:46, 50:] = 30                     # 2 コマ目の継ぎ目に 4px の段差
    result = check_sequence(front, pose, frames, masks)
    assert result['verdict'] == 'ng'
    assert {s['frame'] for s in result['spots']} == {1}
    assert result['frames'][1]['seam_ng'] > 0


def test_last_frame_off_the_finished_pose_fails():
    front, pose, frames, masks = scene()
    frames[2] = front.copy()
    frames[2][50:70, 63:93] = 120                  # 最後のコマの腕が完成形から 3px ずれている
    result = check_sequence(front, pose, frames, masks)
    assert result['verdict'] == 'ng'
    assert result['end']['shift'] == 3


def test_write_report_makes_table_and_spot_sheet(tmp_path):
    front, pose, frames, masks = scene()
    frames[1][39:42, 50:] = 230
    frames[1][43:46, 50:] = 30
    result = check_sequence(front, pose, frames, masks)
    write_report(result, frames, front, tmp_path)
    text = (tmp_path / 'report.md').read_text(encoding='utf-8')
    assert '不合格' in text
    assert (tmp_path / 'spots.png').exists()
    assert json.loads((tmp_path / 'result.json').read_text(encoding='utf-8'))['verdict'] == 'ng'


def test_first_frame_with_empty_mask_is_compared_as_a_whole():
    front, pose, frames, masks = scene()
    masks = [np.zeros_like(masks[0])] + masks[1:]   # 最初のコマはまだ何も重ねていない
    result = check_sequence(front, pose, frames, masks)
    assert result['start'] == {'shift': 0.0, 'before': 0.0, 'after': 0.0}
    assert result['verdict'] == 'ok', result['reasons']
