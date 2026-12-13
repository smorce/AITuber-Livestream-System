import numpy as np

from tools import face_regions as fr
from tools.mouth_track import Pose


def _scene():
    rng = np.random.default_rng(0)
    image = np.full((480, 480, 3), 200, np.uint8)
    image[300:420, 160:320] = (180, 30, 30)  # 服
    image += rng.integers(0, 8, image.shape, dtype=np.uint8)
    return image


def test_uncovered_regions_match_the_reference_even_when_the_face_moves():
    reference, pose = _scene(), Pose(240.0, 200.0, 0.0, 1.0)
    moved = np.roll(_scene(), (3, -2), axis=(0, 1))
    diffs = fr.differences([moved], [Pose(238.0, 203.0, 0.0, 1.0)], reference, pose)
    assert diffs['chin'][0] < fr.THRESHOLDS['chin'][0] and diffs['chest'][0] < fr.THRESHOLDS['chest'][0]


def test_a_hand_over_the_chest_is_measured_as_covered():
    reference, pose = _scene(), Pose(240.0, 200.0, 0.0, 1.0)
    hand = reference.copy()
    hand[320:380, 210:270] = (240, 205, 185)
    diffs = fr.differences([hand], [pose], reference, pose)
    assert diffs['chest'][0] > fr.THRESHOLDS['chest'][1] and diffs['chin'][0] < fr.THRESHOLDS['chin'][0]


def test_weights_become_digits_and_fade_out_around_covered_frames():
    text = fr.weights([0] * 10 + [99] + [0] * 10, 18, 40)
    assert len(text) == 21 and text[0] == '9' and text[10] == '0'
    # 隠れるコマの前後 REACH 秒（24fps で 3 コマ）も0にして、手が来る前に動きを止める
    assert set(text[7:14]) == {'0'} and text[6] == '9'
    assert fr.weights([29], 18, 40)[0] in '45'


def test_the_margin_around_covered_frames_is_the_same_time_at_any_frame_rate():
    # 96fps の動画でも、24fps の 3 コマと同じ 0.125 秒（12 コマ）前から止める
    text = fr.weights([0] * 20 + [99] + [0] * 20, 18, 40, fps=96)
    assert set(text[8:33]) == {'0'} and text[7] == '9' and text[33] == '9'
