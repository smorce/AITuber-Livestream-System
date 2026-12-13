import numpy as np

from tools import clip_timing as ct


def _frames(still_head, moving, still_tail):
    frames = [np.zeros((120, 120), np.float32)] * still_head
    frames += [np.full((120, 120), 10.0 * (i + 1), np.float32) for i in range(moving)]
    return frames + [frames[-1]] * still_tail


def test_loops_skip_still_frames_but_keep_a_few_before_and_after_the_motion():
    frames = _frames(20, 30, 25)
    first, last = ct.active(frames)
    assert (first, last) == (20, 48)
    assert ct.loop_timing(frames) == {'in': 20 - ct.KEEP_BEFORE, 'out': 48 + ct.KEEP_AFTER}


def test_transitions_only_trim_their_still_tail():
    frames = _frames(5, 30, 25)
    assert ct.transition_timing(frames) == {'out': 33 + ct.KEEP_ARRIVAL}


def test_clips_without_still_ends_or_without_motion_are_left_whole():
    assert ct.loop_timing(_frames(1, 40, 1)) == {}
    assert ct.loop_timing([np.zeros((120, 120), np.float32)] * 30) == {}
    assert ct.transition_timing(_frames(0, 40, 1)) == {}


def test_motion_that_ends_where_it_started_is_left_whole():
    frames = [np.full((120, 120), v, np.float32) for v in (0, 2, 1)]
    assert ct.active(frames) is None
    assert ct.loop_timing(frames) == {} and ct.transition_timing(frames) == {}
