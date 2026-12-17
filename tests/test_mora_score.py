import pytest

np = pytest.importorskip('numpy')
from tools.lipsync_compare.mora_score import score, shape


def test_geometry():
    assert shape(0, 0) == 'closed'
    assert [shape(*p) for p in [(26, 21), (25, 8), (17, 10), (25, 15), (21, 15)]] == list('aiueo')


def test_centres_and_lip_closure():
    frames = np.zeros((240, 11))
    frames[48:54, 5] = 255
    frames[120:132, 1] = 21
    frames[120:132, 10] = 26
    assert score(frames, [['ma', 0, .2], ['N', .2, .3], ['ki', .3, .4]]) == (1, 2, 1, 1)
    frames[116:120, 1] = 8
    assert score(frames, [['ma', 0, .2]]) == (1, 1, 0, 1)


def test_fixed_vowel_points():
    from tools.lipsync_compare.mora_score import manual_score
    frames = np.zeros((240, 11))
    frames[48:54, 5] = 255
    frames[126, 1], frames[126, 10] = 21, 26
    assert manual_score(frames, [(10, 'a'), (20, 'i')]) == (1, 2)
