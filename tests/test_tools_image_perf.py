"""最適化前の画素配列と同じ dtype・形状・値であることを確認する。"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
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


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='tools-image-golden-') as tmp:
        print(json.dumps(capture(sys.argv[1], Path(tmp)), sort_keys=True))
