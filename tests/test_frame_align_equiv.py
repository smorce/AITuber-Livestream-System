"""フレーム位置合わせ align の結果・出力画素・全候補の誤差が、参照実装と一致することを確認する。

参照実装は 4b9ebf7 時点の tools/build_avatar_frame.py の align と _warp を写したもの。
align の探索順序・同値時の採用規則（厳密な <、先に見つかった候補を優先）を変える最適化は、このテストで検出する。
"""
import hashlib
from pathlib import Path

import numpy as np
from PIL import Image
import pytest

from tools import build_avatar_frame as baf

ASSETS = Path(__file__).resolve().parents[1] / 'avatar/rose'
FACE = (150, 60, 330, 260)


def _reference_warp(pil, scale, dx, dy, output_size=None):
    size = pil.height
    c = size / 2
    coeffs = (1 / scale, 0, c - (c + dx) / scale, 0, 1 / scale, c - (c + dy) / scale)
    return pil.transform(output_size or (size, size), Image.AFFINE, coeffs, Image.BICUBIC)


def _reference_align(frame, image, region=FACE, record=None):
    """4b9ebf7 の align。record にリストを渡すと、評価した (scale, dx, dy, err) を順に積む。"""
    x0, y0, x1, y1 = region
    ref = frame[y0:y1, x0:x1].mean(axis=2)
    pil = Image.fromarray(np.clip(image, 0, 255).astype(np.uint8))
    x_start, x_stop, _ = slice(x0, x1).indices(pil.height)
    y_start, y_stop, _ = slice(y0, y1).indices(pil.height)
    box = (x_start, y_start, max(x_start, x_stop), max(y_start, y_stop))
    extent = (max(1, box[2]), max(1, box[3]))

    def score(scale, dx, dy):
        candidate = _reference_warp(pil, scale, dx, dy, extent)
        cand = np.asarray(candidate.crop(box), dtype=np.float32).mean(axis=2)
        err = float(np.mean((cand - ref) ** 2))
        if record is not None:
            record.append((float(scale), dx, dy, err))
        return err

    best = None
    for scale in np.arange(0.96, 1.041, 0.01):
        for dy in range(-8, 9, 2):
            for dx in range(-8, 9, 2):
                err = score(scale, dx, dy)
                if best is None or err < best[0]:
                    best = (err, scale, dx, dy)
    _, scale, dx, dy = best
    for ddy in (-1, 0, 1):
        for ddx in (-1, 0, 1):
            err = score(scale, dx + ddx, dy + ddy)
            if err < best[0]:
                best = (err, scale, dx + ddx, dy + ddy)
    _, scale, dx, dy = best
    return np.asarray(_reference_warp(pil, scale, dx, dy), dtype=np.float32), (round(float(scale), 3), dx, dy)


def _pixel_sha(image):
    return hashlib.sha256(np.ascontiguousarray(np.clip(image, 0, 255).astype(np.uint8)).tobytes()).hexdigest()


def _random_pair(seed, related):
    rng = np.random.default_rng(seed)
    frame = rng.uniform(0, 255, (480, 480, 3)).astype(np.float32)
    if not related:
        return frame, rng.uniform(0, 255, (480, 480, 3)).astype(np.float32)
    # 既知の倍率・移動を掛けた絵に雑音を足し、最良候補が格子の端や中心に偏らないようにする。
    smooth = baf.blur(frame[..., 0], 6)[..., None] * np.float32(0.6) + frame * np.float32(0.4)
    smooth = smooth.astype(np.float32)
    moved = baf.warp(smooth, 1.02, 3, -5) + rng.normal(0, 6, (480, 480, 3))
    return smooth, np.clip(moved, 0, 255).astype(np.float32)


def _asset_pair():
    try:
        with Image.open(ASSETS / 'background.png') as source:
            frame = source.convert('RGB').resize((480, 480), Image.LANCZOS)
        with Image.open(ASSETS / 'mouth_open.png') as source:
            mouth = source.convert('RGBA')
    except (OSError, ValueError) as error:
        pytest.skip(f'avatar/rose の素材を読めません: {error}')
    # bench/tools_image_bench.py の build_avatar_frame と同じ組み立て。
    image = frame.convert('RGBA')
    image.alpha_composite(mouth, dest=(214, 198))
    return (np.asarray(frame, dtype=np.float32), np.asarray(image.convert('RGB'), dtype=np.float32))


CASES = {
    'random-independent': lambda: _random_pair(20261215, related=False),
    'random-warped': lambda: _random_pair(5, related=True),
    'avatar-rose-mouth': _asset_pair,
}


@pytest.fixture(params=sorted(CASES), scope='module')
def case(request):
    frame, image = CASES[request.param]()
    expected_record = []
    expected = _reference_align(frame, image, FACE, expected_record)
    return frame, image, expected, expected_record


def test_align_matches_reference_fit_and_pixels(case):
    frame, image, (expected_image, expected_fit), _ = case
    actual_image, actual_fit = baf.align(frame, image, FACE)
    # (a) 返す (scale, dx, dy)
    assert actual_fit == expected_fit
    assert all(type(a) is type(b) for a, b in zip(actual_fit, expected_fit))
    # (b) 返す画像の uint8 化した画素
    assert actual_image.dtype == expected_image.dtype and actual_image.shape == expected_image.shape
    assert _pixel_sha(actual_image) == _pixel_sha(expected_image)


def test_align_evaluates_the_same_candidates_with_identical_errors(case, monkeypatch):
    """(c) align が実際に作った候補画像を、参照実装と同じ採点式で評価し、全候補の誤差を float として比べる。

    採点そのものは差し替えず、baf._warp の呼び出しを観測するだけにする。最後の1回は出力画像の作成。
    """
    frame, image, _, expected_record = case
    seen = []
    real_warp = baf._warp

    def spy(pil, scale, dx, dy, output_size=None):
        result = real_warp(pil, scale, dx, dy, output_size)
        seen.append((float(scale), dx, dy, output_size, result))
        return result

    monkeypatch.setattr(baf, '_warp', spy)
    baf.align(frame, image, FACE)

    *candidates, final = seen
    assert final[3] is None
    x0, y0, x1, y1 = FACE
    ref = frame[y0:y1, x0:x1].mean(axis=2)
    actual_record = []
    for scale, dx, dy, output_size, result in candidates:
        assert output_size == (x1, y1)
        cand = np.asarray(result.crop(FACE), dtype=np.float32).mean(axis=2)
        actual_record.append((scale, dx, dy, float(np.mean((cand - ref) ** 2))))
    # 同じ候補列（729 の粗い探索＋9 の細かい探索）を、同じ順序で評価している。
    assert len(expected_record) == 729 + 9
    assert [r[:3] for r in actual_record] == [r[:3] for r in expected_record]
    # 誤差値はビット単位で一致する（== は NaN を含まないことも確かめる）。
    assert [r[3].hex() for r in actual_record] == [r[3].hex() for r in expected_record]
    assert all(r[3] == r[3] for r in expected_record)
