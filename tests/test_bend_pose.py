import math

import numpy as np

from tools.bend_pose import bend


def scene():
    """灰色の壁に、肘(20,80)から手(20,30)へのびる縦の腕。手の先に赤い点。"""
    image = np.full((100, 100, 3), 200.0)
    mask = np.zeros((100, 100))
    image[30:80, 17:24] = (180, 40, 40)
    mask[30:80, 17:24] = 1
    image[29:32, 19:22] = (255, 0, 0)
    return image, mask


def red_center(image):
    ys, xs = np.nonzero((image[..., 0] > 230) & (image[..., 1] < 60))
    return xs.mean(), ys.mean()


def test_zero_bend_keeps_image():
    image, mask = scene()
    assert np.allclose(bend(image, mask, pivot=(20, 80), tip=(20, 30), angle=0), image)


def test_hand_turns_around_the_elbow():
    image, mask = scene()
    out = bend(image, mask, pivot=(20, 80), tip=(20, 30), angle=10)
    # 画像座標（yが下向き）で正の角度は時計回り：上を向いた手は右へ動く
    x, y = red_center(out)
    assert abs(x - (20 + 50 * math.sin(math.radians(10)))) < 1.5
    assert abs(y - (80 - 50 * math.cos(math.radians(10)))) < 1.5


def test_far_from_the_arm_nothing_moves():
    image, mask = scene()
    image[:, 70:] = np.linspace(0, 255, 30)[None, :, None]
    out = bend(image, mask, pivot=(20, 80), tip=(20, 30), angle=10)
    assert np.allclose(out[:, 70:], image[:, 70:])


def test_shift_moves_the_hand_not_the_elbow():
    image, mask = scene()
    out = bend(image, mask, pivot=(20, 80), tip=(20, 30), angle=0, shift=(0, -6))
    x, y = red_center(out)
    assert abs(x - 20) < 1 and abs(y - 24) < 1.5
    assert np.allclose(out[78:80, 17:24], image[78:80, 17:24], atol=30)


def test_arm_mask_keeps_wide_changes_and_drops_thin_lines():
    from tools.bend_pose import arm_mask
    frame = np.full((120, 120, 3), 200.0)
    image = frame.copy()
    image[20:100, 70:100] = (180, 40, 40)      # 描き足された腕（幅30）
    image[10:110, 20:23] = (60, 60, 60)        # 描き直しでずれた線（幅3）
    image[40:43, 10:60] = (60, 60, 60)
    mask = arm_mask(frame, image)
    assert mask[60, 85] == 1 and mask[22, 72] == 1
    assert mask[60, 21] == 0 and mask[41, 30] == 0


def test_arm_mask_takes_in_a_hand_drawn_only_by_outline_next_to_the_arm():
    from tools.bend_pose import arm_mask
    frame = np.full((140, 140, 3), 200.0)
    image = frame.copy()
    image[60:130, 70:100] = (180, 40, 40)      # 腕
    image[30:33, 70:100] = image[57:60, 70:100] = (60, 60, 60)   # 肌の上に重なった手は輪郭だけが変わる
    image[30:60, 70:73] = image[30:60, 97:100] = (60, 60, 60)
    image[10:130, 20:23] = (60, 60, 60)        # 腕から離れた線
    mask = arm_mask(frame, image)
    assert mask[45, 85] == 1
    assert mask[60, 21] == 0


def test_bend_has_no_seams_around_the_arm():
    image, mask = scene()
    image[:, :, 1] = np.linspace(0, 255, 100)[:, None]    # 縦に明るさが変わる壁
    out = bend(image, mask, pivot=(20, 80), tip=(20, 30), angle=0, shift=(0, -8))
    # 腕の横の壁も一緒に動くが、動く量はなめらかに 0 へ落ちる：横どうしの画素で大きく跳ばない
    jump = np.abs(np.diff(out[20:60, 24:70, 1], axis=1))
    assert jump.max() < 3
