import numpy as np

from tools.transition_qa import line_map, motion_issues, pose_gap, seam_issues, static_issues


def picture():
    """白い壁に、横切る黒い線（y=40）。右半分（x>=50）が差し替える範囲。"""
    image = np.full((80, 100, 3), 230.0)
    image[39:42, :] = 30
    mask = np.zeros((80, 100))
    mask[:, 50:] = 1
    return image, mask


def test_line_map_finds_dark_lines():
    image, _ = picture()
    lines = line_map(image)
    assert lines[40, 10] and lines[40, 90]
    assert not lines[20, 10]


def test_matching_seam_has_no_issues():
    image, mask = picture()
    assert seam_issues(image, image.copy(), mask) == []


def test_step_at_the_seam_is_found():
    original, mask = picture()
    composite = original.copy()
    composite[39:42, 50:] = 230
    composite[43:46, 50:] = 30            # 差し替えた側の線が 4px 下にずれた段差
    issues = seam_issues(original, composite, mask)
    assert issues and all(45 <= i.x <= 55 for i in issues)
    assert any(i.kind == 'step' and i.level == 'ng' and i.size >= 3 for i in issues)


def test_gap_at_the_seam_is_found():
    original, mask = picture()
    composite = original.copy()
    composite[39:42, 50:60] = 230         # 継ぎ目のすぐ先で線が切れている
    issues = seam_issues(original, composite, mask)
    assert any(i.kind == 'cut' and i.level == 'ng' for i in issues)


def test_change_outside_the_replaced_area_is_found():
    original, mask = picture()
    composite = original.copy()
    composite[10:14, 10:14] = 0           # 顔などの変えてはいけない所が変わった
    issues = static_issues(original, composite, mask)
    assert issues and all(x < 20 and y < 20 for x, y, _ in issues)
    assert static_issues(original, original.copy(), mask) == []


def test_outline_running_along_the_edge_is_not_an_issue():
    original, mask = picture()
    original[39:42, :] = 230                  # 元の絵には線がない
    composite = original.copy()
    composite[:, 50:53] = 30                  # 重ねた絵の輪郭が縁に沿って走る（腕の外形など）
    assert seam_issues(original, composite, mask) == []


def test_line_hidden_behind_the_new_part_is_not_an_issue():
    original, mask = picture()
    composite = original.copy()
    composite[:, 50:] = 230
    composite[:, 50:53] = 30                  # 腕の輪郭が元の線の先をふさぐ（腕の後ろに隠れた線）
    assert seam_issues(original, composite, mask) == []


def test_seam_that_looks_the_same_as_the_original_is_not_an_issue():
    original, mask = picture()
    original[60:, :] = 25                     # 黒い帯（線の見分けがあいまいな暗い所）
    original[60:, 49] = 5
    composite = original.copy()
    composite[60:, 50:] += 3                  # 見た目では分からないほどの差
    composite[60:, 49] = 25
    assert seam_issues(original, composite, mask) == []


def test_two_pixel_step_is_reported_as_small():
    original, mask = picture()
    composite = original.copy()
    composite[39:42, 50:] = 230
    composite[41:44, 50:] = 30                # 2px の段差（暗い所では目立たないが、ピクセル単位では合っていない）
    issues = seam_issues(original, composite, mask)
    assert issues and all(i.level == 'small' for i in issues)


def test_one_pixel_step_is_not_an_issue():
    original, mask = picture()
    composite = original.copy()
    composite[39:42, 50:] = 230
    composite[40:43, 50:] = 30                # 1px（動画のぼけ・線の太さの範囲）
    assert seam_issues(original, composite, mask) == []


def test_arm_moving_inside_over_plain_background_is_not_an_issue():
    original, mask = picture()
    original[39:42, :] = 230                  # 縁のまわりは無地（つながるべき線がない）
    original[10:70, 55:58] = 30               # 差し替える範囲の中、縁のすぐ近くにある腕の輪郭
    composite = original.copy()
    composite[10:70, 55:58] = 230
    composite[10:70, 52:55] = 30              # 腕が範囲の中で 3px 動いた（継ぎ目とは関係ない）
    assert seam_issues(original, composite, mask) == []


def test_faint_shift_of_smooth_shading_is_not_an_issue():
    original, mask = picture()
    original[39:42, :] = 230
    ys = np.arange(80)[:, None, None]
    original = original - (ys % 8) * 1.5         # 布のなだらかな陰影（線ではない）
    composite = original.copy()
    composite[:, 50:] = np.roll(original, 3, axis=0)[:, 50:]   # 陰影だけが 3px ずれる（目では分からない）
    assert seam_issues(original, composite, mask) == []


def moving_masks(steps, sizes=None):
    """四角（腕の代わり）が steps の位置を順に動くマスクの列。"""
    masks = []
    for k, x in enumerate(steps):
        side = sizes[k] if sizes else 10
        m = np.zeros((60, 120))
        m[20:20 + side, x:x + side] = 1
        masks.append(m)
    return masks


def test_smooth_motion_has_no_issues():
    assert motion_issues(moving_masks(range(10, 60, 3))) == []


def test_sudden_jump_of_the_arm_is_found():
    steps = [10, 13, 16, 19, 34, 37, 40, 43]       # 4 コマ目→5 コマ目だけ 15px 跳ぶ
    issues = motion_issues(moving_masks(steps))
    assert [(i, kind) for i, kind, _ in issues] == [(4, 'jump')]


def test_one_frame_change_of_the_area_is_found():
    sizes = [10, 10, 10, 15, 10, 10, 10]            # 1 コマだけ範囲が大きい（ちらつき・手の大きさの変化）
    issues = motion_issues(moving_masks(range(10, 45, 5), sizes))
    assert [(i, kind) for i, kind, _ in issues] == [(3, 'flicker')]


def test_frames_before_anything_is_overlaid_are_not_a_jump():
    masks = [np.zeros((60, 120))] * 2 + moving_masks(range(40, 60, 3))   # 最初の 2 コマはまだ何も重ねていない
    assert motion_issues(masks) == []


def test_pose_gap_measures_the_offset_to_the_finished_pose():
    rng = np.random.default_rng(0)
    target = rng.uniform(0, 255, (60, 60, 3))
    region = np.zeros((60, 60))
    region[15:45, 15:45] = 1
    same = pose_gap(target.copy(), target, region)
    assert same.shift == 0 and same.before == 0
    moved = np.roll(target, 3, axis=1)              # 最後のコマが完成形から 3px ずれている
    gap = pose_gap(moved, target, region)
    assert gap.shift == 3 and gap.after < gap.before / 10


# --- 正解データ（人が判定した実例）---
# labels.json の expect: ng = 必ず NG で拾う / small = 小さいずれとして拾う / ok = 拾わない。
# known が付いたものは、今の検出器ではまだ正しく判定できない既知の見落とし・誤検出（直れば strict で気づける）。
import json
from pathlib import Path

import pytest

GOLDEN = Path(__file__).parent / 'fixtures' / 'transition_qa'
CASES = json.loads((GOLDEN / 'labels.json').read_text(encoding='utf-8'))
DATA = np.load(GOLDEN / 'golden.npz')


def levels_near(index, reach=4):
    case = CASES[index]
    issues = seam_issues(DATA['original'][index].astype(float), DATA['composite'][index].astype(float),
                         DATA['mask'][index])
    ax, ay = case['at']
    return {i.level for i in issues if abs(i.x - ax) <= reach and abs(i.y - ay) <= reach}


def golden(expect):
    marks = lambda c: [pytest.mark.xfail(strict=True, reason=c['known'])] if c.get('known') else []
    return [pytest.param(i, id=f"{c['source']}-{c['id']}", marks=marks(c))
            for i, c in enumerate(CASES) if c['expect'] == expect]


@pytest.mark.parametrize('index', golden('ng'))
def test_golden_misalignment_is_ng(index):
    assert 'ng' in levels_near(index)


@pytest.mark.parametrize('index', golden('small'))
def test_golden_small_shift_is_small(index):
    assert 'small' in levels_near(index)


@pytest.mark.parametrize('index', golden('ok'))
def test_golden_clean_seam_is_not_reported(index):
    assert levels_near(index) == set()
