import io
import wave

import pytest

np = pytest.importorskip('numpy')
pytest.importorskip('pyopenjtalk')
from mora import align, read_moras


def test_reading():
    assert read_moras('ま、まあ……') == ['ma', '|', 'ma', 'a']
    assert read_moras('ちゃんと、ぱっと') == ['cha', 'N', 'to', '|', 'pa', 'cl', 'to']
    assert read_moras('な、何よ……') == ['na', '|', 'na', 'ni', 'yo']
    assert read_moras('３本')
    assert not read_moras('……！？')


def test_align_pauses_and_reject_mismatch():
    out = io.BytesIO()
    with wave.open(out, 'wb') as w:
        w.setparams((1, 2, 16000, 0, 'NONE', ''))
        w.writeframes(np.repeat([0, 5000, 0, 6000, 0], [1600, 2400, 4800, 2400, 3200]).astype('<i2').tobytes())
    marks = align('ま、ぱ', out.getvalue())
    assert [m[0] for m in marks] == ['ma', 'pa']
    assert marks[0][1:] == pytest.approx([.10, .25], abs=.02)
    assert marks[1][1:] == pytest.approx([.55, .70], abs=.02)
    assert not align('あいうえおかきくけこさしすせそ', out.getvalue())
    assert not align('あ', b'')


def test_reject_unexplained_gap_and_join_wavs():
    from mora import plan
    out = io.BytesIO()
    with wave.open(out, 'wb') as w:
        w.setparams((1, 2, 16000, 0, 'NONE', ''))
        w.writeframes(np.repeat([5000, 0, 6000], [2400, 8000, 2400]).astype('<i2').tobytes())
    wav = out.getvalue()
    assert plan([('まめ', wav)]) == []
    marks = plan([('ま、め', wav), ('ま、め', wav)])
    assert len(marks) == 4
    assert marks[2][1] == pytest.approx(.8)
    assert not plan([('ま、め', wav), ('まめ', wav)])
