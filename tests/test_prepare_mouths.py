import numpy as np
from PIL import Image

from tools import prepare_mouths as pm


def test_mouth_keeps_the_center_and_fades_out_the_chin_corners():
    source = np.full((48, 112, 3), 200, np.uint8)
    sprite = pm.prepare(Image.fromarray(source), scale=2 / 3)
    assert sprite.size == (75, 32) and sprite.mode == 'RGBA'
    alpha = np.asarray(sprite)[..., 3]
    assert alpha[16, 37] == 255
    assert alpha[31, 2] == 0 and alpha[31, 72] == 0  # 下の角（あご・襟）
    assert alpha[0, 0] == 0


def test_build_writes_each_shape_from_its_source(tmp_path):
    for i, value in enumerate((10, 250), 1):
        Image.fromarray(np.full((48, 112, 3), value, np.uint8)).save(tmp_path / f'口パク_0{i}.jpg')
    out = tmp_path / 'out'
    pm.build(tmp_path, out, {'closed': '口パク_01.jpg', 'open': '口パク_02.jpg'}, scale=2 / 3)
    closed = np.asarray(Image.open(out / 'closed.png'))
    opened = np.asarray(Image.open(out / 'open.png'))
    assert closed[16, 37, 0] < 30 and opened[16, 37, 0] > 230
