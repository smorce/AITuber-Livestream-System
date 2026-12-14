"""最適化前の画素配列と同じ dtype・形状・値であることを確認する。"""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image
import pytest

from bench.tools_image_bench import THREAD_ENV, TOOLS, prepare_case

GOLDEN = Path(__file__).parent / 'fixtures/tools_image_golden.json'


def record(array):
    # 画素順を固定し、PNG の圧縮や付属情報を比較対象から外す。
    pixels = np.asarray(array, dtype=array.dtype.newbyteorder('<'))
    return {'dtype': array.dtype.name, 'shape': list(array.shape),
            'sha256': hashlib.sha256(pixels.tobytes(order='C')).hexdigest()}


def capture(name, folder):
    run = prepare_case(name, folder, quick=True)
    if name == 'build_inbetweens':
        # 符号化に渡すコマの順序と全画素を、ffmpeg の版や設定に依存せず確認する。
        with patch('tools.build_inbetweens._encode') as encode:
            run()
        encode.assert_called_once()
        arrays = dict(enumerate(encode.call_args.args[0]))
    else:
        result = run()
        arrays = result if name in ('bend_pose', 'seam_fix') else {}
        for path in sorted((folder / 'out').glob('*.png')):
            with Image.open(path) as image:
                arrays[path.name] = np.asarray(image)
    assert arrays
    return {str(key): record(array) for key, array in arrays.items()}


@pytest.mark.parametrize('name', TOOLS)
def test_pixels_match_before_optimization(name):
    golden = json.loads(GOLDEN.read_text(encoding='utf-8'))
    # 色補正で使う BLAS のスレッド設定を基準生成時と揃える。
    result = subprocess.check_output([sys.executable, '-m', 'test_tools_image_perf', name],
                                     env=dict(os.environ, **THREAD_ENV,
                                              PYTHONPATH=os.pathsep.join(sys.path)), text=True)
    assert json.loads(result.splitlines()[-1]) == golden[name]


def test_frame_mask_fast_path_matches_original_traversal():
    from tools import build_avatar_frame as tool

    pytest.importorskip('cv2')
    # 同面積の塊、斜めにつながる穴、画像端を含むマスクを確認する。
    tied = np.zeros((12, 12), dtype=bool)
    tied[1:3, 5:7] = True
    tied[3:5, 3:5] = True
    holes = np.ones_like(tied)
    holes[[0, 1, 2], [0, 1, 2]] = False
    rng = np.random.default_rng(42)
    for mask in (tied, holes, rng.random((31, 37)) < 0.6):
        for largest in (False, True):
            fast = tool.drop_specks(mask, 3, largest)
            with patch.object(tool, 'cv2', None):
                np.testing.assert_array_equal(fast, tool.drop_specks(mask, 3, largest))
        fast = tool.fill_holes(mask)
        with patch.object(tool, 'cv2', None):
            np.testing.assert_array_equal(fast, tool.fill_holes(mask))


@pytest.mark.parametrize('expands', [True, False], ids=['with-ring', 'empty-ring'])
def test_spread_matches_original_float32_result(expands):
    from tools.bend_pose import box_blur, grow
    from tools.seam_fix import spread

    source = np.arange(50, dtype=np.float32).reshape(5, 5, 2) / 7
    known = np.zeros((5, 5), dtype=bool)
    known[1, 1] = known[1, 3] = True
    allowed = np.full_like(known, expands)
    reach = 2
    actual_values, actual_distance = spread(source, known, allowed, reach)

    # fa859d2 と同じチャンネル単位の平滑化と np.where で、値と型を求める。
    values = np.where(known[..., None], source, 0.0)
    distance = np.where(known, 0.0, np.inf)
    for step in range(1, reach + 1):
        ring = grow(known, 1) & ~known & allowed
        if not ring.any():
            break
        weight = box_blur(known.astype(np.float64), 1)[..., None]
        around = np.stack([box_blur(values[..., k], 1) for k in range(values.shape[2])], axis=2)
        values = np.where(ring[..., None], around / np.maximum(weight, 1e-9), values)
        distance[ring] = step
        known = known | ring

    assert bool((distance == reach).any()) == expands
    np.testing.assert_array_equal(actual_values, values, strict=True)
    np.testing.assert_array_equal(actual_distance, distance, strict=True)


@pytest.mark.parametrize(
    ('seed_rows', 'allowed_rows', 'dtype'),
    [
        ([[1, 0], [0, 0]], [[1, 0]], bool),
        ([[1, 0]], [[1, 0], [0, 1]], bool),
        ([[0, 0], [0, 0]], [[1, 1]], bool),
        ([[1, 0], [0, 0]], [[1, 0], [0, 1]], bool),
        ([[1, 0]], [[1, 2], [0, 1]], np.uint8),
    ],
    ids=['broadcast-allowed', 'broadcast-seed', 'empty-seed', 'same-shape', 'integer'],
)
def test_reach_matches_original_grow_iteration(seed_rows, allowed_rows, dtype):
    from tools.bend_pose import grow, reach

    pytest.importorskip('cv2')
    seed = np.array(seed_rows, dtype=dtype)
    allowed = np.array(allowed_rows, dtype=dtype)
    expected = seed & allowed
    while True:
        more = grow(expected, 1) & allowed
        if (more == expected).all():
            break
        expected = more

    assert expected.shape == (2, 2)
    np.testing.assert_array_equal(reach(seed, allowed), expected, strict=True)


def encode_before_optimization(source, out, size, fps, threshold, ffmpeg):
    from tools.build_inbetweens import trim

    # fa859d2 の読み出しと、フレームごとに bytes を作る符号化入力を再現する。
    read = []
    small = min(size, 240)
    for path in sorted(source.glob('*.png')):
        with Image.open(path) as png:
            image = png.convert('RGB')
        read.append((np.asarray(image.resize((size, size), Image.LANCZOS)),
                     np.asarray(image.convert('L').resize((small, small)), np.float32)))
    gray = [g for _, g in read]
    from_start = [float(np.abs(g - gray[0]).mean()) for g in gray]
    to_end = [float(np.abs(g - gray[-1]).mean()) for g in gray]
    kept = trim(from_start, to_end, threshold)
    frames = [read[i][0] for i in kept]
    h, w = frames[0].shape[:2]
    command = [ffmpeg, '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24',
               '-s', f'{w}x{h}', '-r', str(fps), '-i', '-', '-c:v', 'libx264',
               '-crf', '18', '-pix_fmt', 'yuv420p', '-g', str(fps), '-movflags',
               '+faststart', str(out)]
    subprocess.run(command, input=b''.join(frame.tobytes() for frame in frames), check=True)
    return len(kept)


def decode_frame_records(path, ffmpeg):
    # PPM で rgb24 の画素と、復号結果のフレームごとの幅・高さを受け取る。
    stream = io.BytesIO(subprocess.check_output(
        [ffmpeg, '-v', 'error', '-i', str(path), '-map', '0:v:0',
         '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-c:v', 'ppm',
         '-f', 'image2pipe', '-']))
    frames = []
    while magic := stream.readline():
        assert magic == b'P6\n'
        width, height = map(int, stream.readline().split())
        assert stream.readline() == b'255\n'
        rgb = np.frombuffer(stream.read(width * height * 3), dtype=np.uint8)
        frames.append(record(rgb.reshape(height, width, 3)))
    return frames


def test_inbetweens_encoded_frames_match_before_optimization(tmp_path):
    from tools.build_inbetweens import _convert_one

    ffmpeg = shutil.which('ffmpeg')
    if ffmpeg is None:
        pytest.skip('FFmpeg is required for the encoding comparison')
    source = tmp_path / 'source'
    source.mkdir()
    size = 64
    shades = (24, 24, 24, 88, 152, 216, 216, 216)
    for i, shade in enumerate(shades):
        pixels = np.full((size, size, 3), (shade, shade // 2, 255 - shade), dtype=np.uint8)
        pixels[8:24, 16:48] = (255 - shade, shade, shade // 2)
        image = Image.fromarray(pixels)
        if i % 2:
            image = image.convert('RGBA')
        if i in (3, 4):
            image = image.resize((80, 72))
        image.save(source / f'{i:04d}.png')

    current, original = tmp_path / 'current.mp4', tmp_path / 'original.mp4'
    kept_original = encode_before_optimization(source, original, size, 24, 1.0, ffmpeg)
    _, total, kept_current = _convert_one(source, current, size, 24, 1.0)
    expected = decode_frame_records(original, ffmpeg)
    actual = decode_frame_records(current, ffmpeg)
    assert total == len(shades)
    assert len(actual) == len(expected) == kept_current == kept_original == 6
    assert len({frame['sha256'] for frame in expected}) >= 4
    assert all(frame['dtype'] == 'uint8' and frame['shape'] == [size, size, 3] for frame in expected)
    assert actual == expected


def test_benchmark_imports_without_resource_in_fresh_python():
    code = '''
import importlib.abc
import sys

sys.modules.pop('resource', None)

class BlockResource(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == 'resource':
            raise ModuleNotFoundError("No module named 'resource'", name=fullname)

sys.meta_path.insert(0, BlockResource())
from bench.tools_image_bench import TOOLS, prepare_case

assert 'seam_fix' in TOOLS
assert callable(prepare_case)
'''
    subprocess.run([sys.executable, '-c', code], cwd=GOLDEN.parents[2], check=True)


@pytest.mark.parametrize(('platform', 'peak'), [('linux', 125_000), ('darwin', 128_000_000)])
def test_benchmark_rss_uses_decimal_mb(monkeypatch, tmp_path, platform, peak):
    from bench import tools_image_bench as benchmark

    resource = SimpleNamespace(
        RUSAGE_SELF=0,
        RUSAGE_CHILDREN=1,
        getrusage=lambda who: SimpleNamespace(ru_maxrss=peak if who == 1 else peak // 2),
    )
    monkeypatch.setitem(sys.modules, 'resource', resource)
    monkeypatch.setattr(sys, 'platform', platform)
    monkeypatch.setattr(benchmark, 'prepare_case', lambda *args: lambda: None)
    _, rss = benchmark.run_case('seam_fix', tmp_path, quick=True)
    assert rss == 128.0


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='tools-image-golden-') as tmp:
        print(json.dumps(capture(sys.argv[1], Path(tmp)), sort_keys=True))
