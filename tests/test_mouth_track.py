import math

import numpy as np
from PIL import Image

from tools import mouth_track as mt

SIZE = 160


def face(seed=0):
    rng = np.random.default_rng(seed)
    noise = rng.random((SIZE // 8, SIZE // 8))
    image = Image.fromarray((noise * 255).astype(np.uint8)).resize((SIZE, SIZE), Image.BICUBIC)
    return np.asarray(image, dtype=np.float32)


def moved(image, dx=0.0, dy=0.0, angle=0.0, scale=1.0, center=(80, 80)):
    """画像を center まわりに回転・拡大し、(dx, dy) ずらした絵。"""
    cx, cy = center
    c, s = math.cos(math.radians(angle)) * scale, math.sin(math.radians(angle)) * scale
    # 出力の点 q から元の点 p = A^-1 (q - center - d) + center を引く。
    inverse = np.linalg.inv(np.array([[c, -s], [s, c]]))
    ys, xs = np.mgrid[0:SIZE, 0:SIZE].astype(np.float32)
    qx, qy = xs - cx - dx, ys - cy - dy
    px = inverse[0, 0] * qx + inverse[0, 1] * qy + cx
    py = inverse[1, 0] * qx + inverse[1, 1] * qy + cy
    return mt.sample(image, px, py)


def test_align_recovers_shift_rotation_and_scale():
    base = face()
    target = moved(base, dx=4.0, dy=-3.0, angle=5.0, scale=1.06)
    key = mt.Pose(80, 80, 0.0, 1.0)
    pose, _ = mt.align(base, key, target, key, size=(24, 24))
    assert abs(pose.x - 84) < 0.3 and abs(pose.y - 77) < 0.3
    assert abs(pose.angle - 5.0) < 0.3
    assert abs(pose.scale - 1.06) < 0.01


def test_align_ignores_a_changed_mouth():
    base = face()
    target = moved(base, dx=2.0, dy=1.0)
    target[88:99, 71:90] = 0  # 口が開いた（除外範囲から少しはみ出す）
    key = mt.Pose(80, 92, 0.0, 1.0)
    pose, _ = mt.align(base, key, target, key, size=(24, 16))
    assert abs(pose.x - 82) < 0.3 and abs(pose.y - 93) < 0.3


def test_track_follows_motion_and_lands_on_both_keyframes():
    base = face()
    end = face(seed=1)  # 最後のキーフレームは別の絵
    frames = [moved(base, dx=0.5 * i) for i in range(6)] + [moved(end, dx=0.4 * (3 - i)) for i in range(4)]
    key = mt.Pose(80, 80, 0.0, 1.0)
    poses = mt.track(frames, key, key, size=(24, 24))
    assert [round(p.x, 1) for p in poses[:6]] == [80.0, 80.5, 81.0, 81.5, 82.0, 82.5]
    assert abs(poses[-4].x - 81.2) < 0.3
    assert poses[-1].x == 80 and poses[-1].y == 80
    assert poses[0].x == 80 and poses[0].y == 80


def test_detect_moves_the_reference_mouth_onto_the_keyframe():
    reference = face()
    keyframe = moved(reference, dx=6.0, dy=4.0, angle=-4.0)
    pose = mt.detect(reference, mt.Pose(80, 90, 0.0, 1.0), keyframe, size=(20, 14))
    expected_x = 80 + 6 + 10 * math.sin(math.radians(4.0))
    expected_y = 80 + 4 + 10 * math.cos(math.radians(4.0))
    assert abs(pose.x - expected_x) < 0.5 and abs(pose.y - expected_y) < 0.5
    assert abs(pose.angle + 4.0) < 0.3 and abs(pose.scale - 1.0) < 0.01


def test_overlay_draws_the_sprite_at_the_tracked_pose():
    frame = np.zeros((SIZE, SIZE, 3), np.float32)
    sprite = np.zeros((10, 20, 4), np.float32)
    sprite[..., 0] = 255
    sprite[..., 3] = 255
    out = mt.overlay(frame, sprite, mt.Pose(49.5, 59.5, 0.0, 1.0))
    red = np.argwhere(out[..., 0] > 128)
    assert red[:, 1].min() == 40 and red[:, 1].max() == 59
    assert red[:, 0].min() == 55 and red[:, 0].max() == 64
    turned = mt.overlay(frame, sprite, mt.Pose(49.5, 59.5, 90.0, 1.0))
    red = np.argwhere(turned[..., 0] > 128)
    assert red[:, 0].max() - red[:, 0].min() > red[:, 1].max() - red[:, 1].min()


def test_cut_then_overlay_puts_the_mouth_back():
    rng = np.random.default_rng(2)
    frame = np.asarray(Image.fromarray((rng.random((20, 20, 3)) * 255).astype(np.uint8)).resize((SIZE, SIZE), Image.BICUBIC), np.float32)
    pose = mt.Pose(80, 80, 7.0, 1.1)
    sprite = mt.cut(frame, pose, size=(30, 24))
    assert sprite.shape == (24, 30, 4)
    assert sprite[12, 15, 3] == 255 and sprite[0, 0, 3] == 0
    blank = np.zeros_like(frame)
    back = mt.overlay(blank, sprite, pose)
    core = (slice(76, 85), slice(74, 87))
    assert np.abs(back[core] - frame[core]).mean() < 6
