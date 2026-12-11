import numpy as np

from tools.seam_fix import snap_steps
from tools.transition_qa import seam_issues


def stepped():
    """白地の横線（y=40）。右半分（x>=50）を差し替えたら、線が 4px 下にずれて段差になった。"""
    original = np.full((80, 120, 3), 230.0)
    original[39:42, :] = 30
    composite = original.copy()
    composite[39:42, 50:] = 230
    composite[43:46, 50:] = 30
    mask = np.zeros((80, 120))
    mask[:, 50:] = 1
    return original, composite, mask


def test_step_at_the_seam_is_closed():
    original, composite, mask = stepped()
    assert seam_issues(original, composite, mask)
    fixed = snap_steps(original, composite, mask)
    assert seam_issues(original, fixed, mask) == []
    assert fixed[40, 51].mean() < 80 and fixed[44, 51].mean() > 180   # 縁では元の線の高さにそろう


def test_far_inside_is_left_as_it_was():
    original, composite, mask = stepped()
    fixed = snap_steps(original, composite, mask, reach=12)
    assert np.array_equal(fixed[:, 80:], composite[:, 80:])           # 縁から 30px 奥（腕の本体）は動かさない


def test_outside_and_clean_seams_are_untouched():
    original, composite, mask = stepped()
    fixed = snap_steps(original, composite, mask)
    assert np.array_equal(fixed[:, :50], composite[:, :50])
    assert np.array_equal(snap_steps(original, original.copy(), mask), original)
