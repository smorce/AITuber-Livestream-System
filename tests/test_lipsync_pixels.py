import pytest

np = pytest.importorskip('numpy')
pytest.importorskip('cv2')
from tools.lipsync_compare.pixels import analyze, lag, mouth, nose_offset, runs


def test_signed_lag():
    x = np.random.default_rng(7).random(120)
    assert lag(x, np.roll(x, 5))[0] == 5
    assert lag(x, np.roll(x, -9))[0] == -9
    assert lag(x, np.zeros_like(x)) is None


def test_moving_face():
    for x, y in [(238, 205), (260, 221)]:
        g = np.full((480, 480), 250, np.uint8)
        g[y-17:y-13, x:x+2] = 155
        g[y:y+2, x-10:x+10] = 180
        assert mouth(g)[0] == 0
        g[y-4:y+6, x-10:x+10] = 130
        assert mouth(g)[:2] == (200, 10)


def test_runs():
    assert runs([True, True, False, True]) == [(0, 2), (3, 4)]

def test_analysis_excludes_claps():
    data = np.zeros((300, 8))
    data[:, 6] = -90
    for i in [30, 270]:
        data[i:i+5, 5] = 255
        data[i:i+5, 6] = -5
    data[120:190, 6] = -16
    data[123:193, 0] = 200
    row = analyze(data)
    assert row['lag'] == row['start'] == row['end'] == 50
    assert row['quiet'] == row['miss'] == 3
    assert row['flat'] == 1167


def test_nose_offset():
    g = np.full((480, 480), 250, np.uint8)
    g[188:192, 235:237] = 160
    assert nose_offset(g, 237, 210) == (1, 20)
    assert np.isnan(nose_offset(g, 0, 0)).all()


def test_width_and_steady_shape():
    from tools.lipsync_compare.pixels import steady_ms
    g = np.full((480, 480), 250, np.uint8)
    g[200:210, 225:247] = 150
    assert mouth(g)[4] == 22
    assert steady_ms([10, 11, 12, 13, 0, 10], [21, 22, 21, 21, 0, 21]) == 50
    assert steady_ms([10, 10, 10, 10], [16, 18, 20, 22]) == 33
