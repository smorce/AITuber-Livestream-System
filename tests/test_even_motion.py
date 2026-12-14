import numpy as np

from tools import even_motion as em

# 24fps で 2〜3 コマおきに止まっていた動きを 4 倍に補間すると、4 コマ動いて 4 コマ止まるのを繰り返す
STOP_GO = [0.0] * 10 + ([3.0] * 4 + [0.05] * 4) * 10 + [0.0] * 10


def _motion(diffs, order):
    total = np.concatenate([[0.0], np.cumsum(diffs)])
    return np.diff(np.interp(order, np.arange(len(total)), total))


def test_the_first_and_last_frames_and_the_length_stay_the_same():
    order = list(em.schedule(STOP_GO))
    assert len(order) == len(STOP_GO) + 1 and order[0] == 0 and order[-1] == len(STOP_GO)


def test_frames_never_go_backwards():
    assert all(b >= a for a, b in zip(em.schedule(STOP_GO), em.schedule(STOP_GO)[1:]))


def test_the_motion_no_longer_stops_every_few_frames():
    moved = _motion(STOP_GO, em.schedule(STOP_GO))[20:-20]
    still = moved < 0.5
    # 元は 4 コマ続けて止まる。並べ直した後は 1 コマも止まらない（同じコマを続けて出すと 60Hz の画面で止まって見える）
    assert not still.any()


def test_still_frames_before_and_after_the_motion_stay_in_place():
    order = list(em.schedule(STOP_GO))
    assert order[:11] == list(range(11)) and order[-10:] == list(range(len(STOP_GO) - 9, len(STOP_GO) + 1))


def test_motion_that_is_already_even_is_left_as_it_is():
    even = [0.0] * 5 + [2.0] * 60 + [0.0] * 5
    assert list(em.schedule(even)) == list(range(len(even) + 1))


def test_stalls_are_measured_as_the_share_of_moving_time_spent_stopped():
    assert em.stalls(STOP_GO) > 0.3
    assert em.stalls([0.0] * 5 + [2.0] * 60 + [0.0] * 5) < 0.05


def test_a_position_between_frames_mixes_the_two_frames():
    frames = [bytes([0] * 6), bytes([100] * 6)]
    assert em.at(frames, 0.25) == bytes([25] * 6) and em.at(frames, 1.0) == frames[1]


def test_frames_that_differ_a_lot_are_not_mixed_so_a_moving_hand_is_not_doubled():
    frames = [bytes([0] * 6), bytes([100] * 6)]
    assert em.at(frames, 0.25, [em.BLEND_MAX + 1]) == frames[0] and em.at(frames, 0.75, [em.BLEND_MAX + 1]) == frames[1]


def test_videos_get_a_keyframe_every_quarter_second_so_seeking_stays_quick():
    command = em.encode_command('out.mp4', 480, 480, 96)
    assert command[command.index('-g') + 1] == '24'
    assert em.encode_command('out.mp4', 480, 480, 24)[command.index('-g') + 1] == '6'


def test_a_lone_blip_on_a_keyframe_is_not_taken_for_motion():
    # キーフレームのコマだけ画質が変わり、止まっている所でも 1 コマだけ差が出る
    even = [0.0] * 5 + [2.0] * 60 + [0.2] * 30
    blips = list(even)
    for i in range(70, 95, 12):
        blips[i] = 0.7
    assert list(em.schedule(blips)) == list(range(len(blips) + 1))
    assert em.stalls(blips) < 0.05
