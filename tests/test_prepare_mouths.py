import json
from pathlib import Path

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


def test_build_points_round_mouths_at_i_but_keeps_their_files(tmp_path):
    for i, value in enumerate((10, 130, 250), 1):
        Image.fromarray(np.full((48, 112, 3), value, np.uint8)).save(tmp_path / f'口パク_0{i}.jpg')
    out = tmp_path / '口'
    shapes = {'closed': '口パク_01.jpg', 'i': '口パク_02.jpg', 'u': '口パク_03.jpg', 'o': '口パク_03.jpg'}
    mapping = pm.build(tmp_path, out, shapes, scale=2 / 3)
    assert mapping == {'closed': '口/closed.png', 'i': '口/i.png', 'u': '口/i.png', 'o': '口/i.png'}
    assert (out / 'u.png').exists() and (out / 'o.png').exists()


def test_rose_shows_i_for_round_mouths_in_video_and_still_faces():
    root = Path(__file__).resolve().parent.parent / 'avatar' / 'rose'
    for path in (root / 'videos' / 'clip_table.json', root / 'videos' / 'videos.json'):
        mouths = json.loads(path.read_text(encoding='utf-8'))['mouths']
        assert mouths['u'] == mouths['o'] == mouths['i'] == '口/i.png', path.name
    faces = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))['faces']
    for name, face in faces.items():
        assert face['mouths']['u'] == face['mouths']['o'] == face['mouths']['i'], name
