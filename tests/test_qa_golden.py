import json

import numpy as np
from PIL import Image

from tools.qa_golden import add_cases
from tools.transition_report import check_sequence, write_report


def make_report(tmp_path):
    """段差のあるコマを含む切り替えを、ファイルに書いて検査までしたもの。"""
    front = np.full((80, 100, 3), 230.0)
    front[39:42, :] = 30
    pose = front.copy()
    step = front.copy()
    step[39:42, 50:] = 230
    step[43:46, 50:] = 30                          # 段差
    mask = np.zeros((80, 100))
    mask[:, 50:] = 1
    frames_dir = tmp_path / 'frames'
    frames_dir.mkdir()
    frames, names = [front.copy(), step, pose.copy()], ['001', '003', '005']
    for name, image in zip(names, frames):
        Image.fromarray(np.uint8(image)).save(frames_dir / f'{name}.png')
        np.save(frames_dir / f'{name}_mask.npy', mask)
    Image.fromarray(np.uint8(front)).save(tmp_path / 'front.png')
    result = check_sequence(front, pose, frames, [mask] * 3)
    write_report(result, frames, front, tmp_path / 'report', names=names)
    return tmp_path / 'report', frames_dir, tmp_path / 'front.png', result


def test_add_cases_stores_every_spot_with_its_judgement(tmp_path):
    report, frames_dir, front, result = make_report(tmp_path)
    golden = tmp_path / 'golden'
    count = len(result['spots'])
    assert count >= 2
    add_cases(report, frames_dir, front, golden, 'demo', ok={2}, known={2: '誤検出: 例'})
    labels = json.loads((golden / 'labels.json').read_text(encoding='utf-8'))
    data = np.load(golden / 'golden.npz')
    assert len(labels) == count == len(data['original']) == len(data['mask'])
    assert labels[0]['expect'] == result['spots'][0]['level'] and labels[0]['frame'] == '003'
    assert labels[1]['expect'] == 'ok' and labels[1]['known'] == '誤検出: 例'
    assert data['original'].shape[1:] == (48, 48, 3)


def test_adding_the_same_source_again_replaces_it(tmp_path):
    report, frames_dir, front, result = make_report(tmp_path)
    golden = tmp_path / 'golden'
    add_cases(report, frames_dir, front, golden, 'demo')
    add_cases(report, frames_dir, front, golden, 'other')
    add_cases(report, frames_dir, front, golden, 'demo', ok={1})
    labels = json.loads((golden / 'labels.json').read_text(encoding='utf-8'))
    assert len(labels) == 2 * len(result['spots'])
    assert [c['source'] for c in labels].count('demo') == len(result['spots'])
    assert next(c for c in labels if c['source'] == 'demo' and c['id'] == 1)['expect'] == 'ok'
    assert len(np.load(golden / 'golden.npz')['original']) == len(labels)
