import json
from pathlib import Path
import shutil
import subprocess
import sys

import cv2
import numpy as np
import pytest

from tools import clip_timing, even_motion, face_regions, mouth_track, transition_qa

ROOT = Path(__file__).resolve().parents[1]
VIDEOS = ROOT / 'avatar/rose/videos'
VIDEO = VIDEOS / '困り顔→胸に手.mp4'
BASE = '95c8dd5a48a9'


def test_committed_video_metadata_has_the_same_content_in_compact_form():
    path = VIDEOS / 'videos.json'
    baseline = subprocess.check_output(['git', 'show', f'{BASE}:{path.relative_to(ROOT)}'], cwd=ROOT)
    actual = path.read_text(encoding='utf-8')
    assert json.loads(actual) == json.loads(baseline)
    assert actual == json.dumps(json.loads(baseline), ensure_ascii=False, separators=(',', ':'))


def test_build_writes_the_same_values_in_compact_form(tmp_path):
    video = tmp_path / VIDEO.name
    video.symlink_to(VIDEO)
    for suffix in ('.track.json', '.face.json'):
        (tmp_path / video.with_suffix(suffix).name).write_bytes(VIDEO.with_suffix(suffix).read_bytes())
    table = json.loads((VIDEOS / 'clip_table.json').read_text(encoding='utf-8'))
    table['timing'] = {video.name: {'in': 2, 'out': 55}}
    (tmp_path / 'clip_table.json').write_text(json.dumps(table), encoding='utf-8')
    from tools import build_avatar_videos

    def unexpected_track(_):
        pytest.fail('The existing track should be reused')

    result, warnings = build_avatar_videos.build(tmp_path, unexpected_track)
    assert not warnings
    subprocess.run([sys.executable, str(ROOT / 'tools/build_avatar_videos.py'), str(tmp_path)], check=True)
    output = (tmp_path / 'videos.json').read_text(encoding='utf-8')
    assert json.loads(output) == result
    assert output == json.dumps(result, ensure_ascii=False, separators=(',', ':'))
    assert set(result['clips'][0]) >= {'frames', 'face', 'in', 'out'}


def _raw(video, pixel_format, *options):
    return subprocess.check_output(['ffmpeg', '-v', 'error', '-i', str(video), *options,
                                    '-f', 'rawvideo', '-pix_fmt', pixel_format, '-'])


@pytest.mark.skipif(not shutil.which('ffmpeg') or not shutil.which('ffprobe'), reason='FFmpeg is required')
def test_streamed_rgb_gray_and_yuv_match_the_original_decoders(tmp_path, monkeypatch):
    width, height, fps = even_motion.probe(VIDEO)
    size = 120
    raw = _raw(VIDEO, 'rgb24', '-vf', f'scale={size}:{size}:flags=lanczos')
    expected = np.frombuffer(raw, np.uint8).reshape(-1, size, size, 3)
    np.testing.assert_array_equal(mouth_track.read_video(VIDEO, size), expected)

    raw = _raw(VIDEO, 'gray')
    expected_gray = [
        cv2.resize(f, (clip_timing.SIZE,) * 2, interpolation=cv2.INTER_AREA).astype(np.float32)
        for f in np.frombuffer(raw, np.uint8).reshape(-1, height, width)
    ]
    frames = clip_timing.read_gray(VIDEO)
    np.testing.assert_array_equal(frames, expected_gray)
    start = [i for i, f in enumerate(expected_gray) if np.abs(f - expected_gray[0]).mean() > clip_timing.MOVE]
    end = [i for i, f in enumerate(expected_gray) if np.abs(f - expected_gray[-1]).mean() > clip_timing.MOVE]
    result = (start[0], end[-1]) if start and end and start[0] <= end[-1] else None
    assert clip_timing.active(frames) == result

    raw = _raw(VIDEO, 'yuv420p')
    size = width * height * 3 // 2
    expected_yuv = [raw[i:i + size] for i in range(0, len(raw), size)]
    yuv = even_motion.read(VIDEO, width, height)
    assert yuv == expected_yuv
    step = width // even_motion.SIZE
    small = [np.frombuffer(f[:width * height], np.uint8).reshape(height, width)
             .reshape(even_motion.SIZE, step, even_motion.SIZE, step).mean(axis=(1, 3)) for f in expected_yuv]
    diffs = [float(np.abs(b - a).mean()) for a, b in zip(small, small[1:])]
    assert even_motion.differences(yuv, width, height) == diffs
    assert even_motion.differences(iter(yuv), width, height) == diffs

    # 実素材から整数位置と補間位置を選び、一括入力とストリーム入力の復号結果を比べる。
    order = [0, 1.25, 1.5, 2, len(yuv) - 1]
    expected_file = tmp_path / 'expected.mp4'
    subprocess.run(even_motion.encode_command(expected_file, width, height, fps),
                   input=b''.join(even_motion.at(yuv, x, diffs) for x in order), check=True)
    monkeypatch.setattr(even_motion, 'stalls', lambda *args: 1.0)
    monkeypatch.setattr(even_motion, 'schedule', lambda *args: order)
    assert even_motion.even(VIDEO, tmp_path) == (1.0, True)
    assert _raw(tmp_path / VIDEO.name, 'yuv420p') == _raw(expected_file, 'yuv420p')


def test_face_weights_preserve_window_edges_and_rounding():
    values = np.random.default_rng(671).uniform(15, 95, 73)
    values[:3] = [18, 19.22222222222222, 40]
    for fps in (0, 24, 96, 1000):
        for data in ([], values[:2], values):
            w = np.clip((40 - np.asarray(data, float)) / 22, 0, 1)
            reach = round(face_regions.REACH * fps)
            expected = ''.join(str(int(round(w[max(0, i-reach):i+reach+1].min() * 9))) for i in range(len(w)))
            assert face_regions.weights(data, 18, 40, fps) == expected


def _detect_reference(reference, mouth, keyframe, size, reach, angles):
    mt = mouth_track
    t, k = mt.blur(reference, 4.0), mt.blur(keyframe, 4.0)
    u, v = mt.region(size, step=2)
    target = mt.sample(t, *mt.warp_points(mt.matrix(mouth), u, v))
    target = (target - target.mean()) / (target.std() + 1e-6)
    best, guess = np.inf, mouth
    for angle in angles:
        for dy in range(-reach, reach + 1, 2):
            for dx in range(-reach, reach + 1, 2):
                pose = mt.Pose(mouth.x + dx, mouth.y + dy, mouth.angle + angle, mouth.scale)
                values = mt.sample(k, *mt.warp_points(mt.matrix(pose), u, v))
                values = (values - values.mean()) / (values.std() + 1e-6)
                cost = float(((values - target) ** 2).mean())
                if cost < best:
                    best, guess = cost, pose
    return mt.align(reference, mouth, keyframe, guess, size)[0]


def test_mouth_detection_and_tracking_equal_the_scalar_search():
    rng = np.random.default_rng(123)
    image = rng.uniform(30, 220, (72, 72)).astype(np.float32)
    pose = mouth_track.Pose(36.123, 34.876, 1.05, 1.02)
    frames = [np.roll(image, i, axis=1) for i in range(5)]
    size, reach, angles = (16, 12), 8, (-12, -6, 0, 6, 12)
    expected = _detect_reference(image, pose, frames[-1], size, reach, angles)
    assert mouth_track.detect(image, pose, frames[-1], size, reach, angles) == expected
    forward, backward = {}, {}
    a, b = pose, expected
    for i in range(1, len(frames) - 1):
        a, err = mouth_track.align(frames[0], pose, frames[i], a, size)
        forward[i] = (a, err)
    for i in range(len(frames) - 2, 0, -1):
        b, err = mouth_track.align(frames[-1], expected, frames[i], b, size)
        backward[i] = (b, err)
    middle = [min(forward[i], backward[i], key=lambda row: row[1])[0] for i in forward]
    assert mouth_track.track(frames, pose, expected, size) == [pose, *middle, expected]


def test_pose_gap_keeps_wraparound_and_shift_tie_breaking():
    rng = np.random.default_rng(171)
    image = rng.uniform(0, 255, size=(25, 33, 3))
    target = np.roll(image, (2, -3), axis=(0, 1))
    for mask in (rng.random(image.shape[:2]) > 0.9, np.ones(image.shape[:2], bool)):
        def diff(dx, dy):
            moved = np.roll(np.roll(image, dy, axis=0), dx, axis=1)
            return float(np.abs(moved - target).sum(axis=2)[mask].mean())

        before = after = diff(0, 0)
        shift = (0, 0)
        for dy in range(-6, 7):
            for dx in range(-6, 7):
                cost = diff(dx, dy)
                if cost < after * 0.98:
                    after, shift = cost, (dx, dy)
        assert transition_qa.pose_gap(image, target, mask) == (float(np.hypot(*shift)), before, after)
