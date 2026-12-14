"""中割の符号化（_encode）の画素一致・エラー伝播・子プロセス回収を固定する。"""
import hashlib
import shutil
import subprocess

import numpy as np
import pytest

from tools import build_inbetweens as bi

needs_ffmpeg = pytest.mark.skipif(shutil.which('ffmpeg') is None, reason='ffmpeg がない')


def _legacy_encode(frames, out, fps):
    # 変更前の _encode を写したもの（全コマを 1 本の bytes に連結して渡す）。
    h, w = frames[0].shape[:2]
    command = ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}', '-r', str(fps), '-i', '-',
               '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-g', str(fps), '-movflags', '+faststart', str(out)]
    raw = b''.join(memoryview(np.ascontiguousarray(frame)) for frame in frames)
    subprocess.run(command, input=raw, check=True)


def _decoded_hashes(path, size):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(path), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
                         capture_output=True, check=True).stdout
    frame_bytes = size * size * 3
    assert len(raw) % frame_bytes == 0
    return [hashlib.sha256(raw[i:i + frame_bytes]).hexdigest() for i in range(0, len(raw), frame_bytes)]


def _frames(size, count, seed):
    """始点・終点の静止区間を持つ固定 seed の合成 RGB コマ。"""
    rng = np.random.default_rng(seed)
    start = rng.integers(0, 256, (size, size, 3), dtype=np.uint8)
    end = rng.integers(0, 256, (size, size, 3), dtype=np.uint8)
    still = 3
    frames = [start.copy() for _ in range(still)]
    moving = count - 2 * still
    for i in range(moving):
        t = (i + 1) / (moving + 1)
        frames.append((start * (1 - t) + end * t).astype(np.uint8))
    frames.extend(end.copy() for _ in range(still))
    # 転置などで非連続になったコマも含める（ascontiguousarray の経路を通す）。
    frames[still] = np.asfortranarray(frames[still])
    return frames


@needs_ffmpeg
@pytest.mark.parametrize('size, count, seed', [(64, 8, 1), (64, 24, 2), (480, 13, 3)])
def test_encode_matches_legacy_pixels(tmp_path, size, count, seed):
    frames = _frames(size, count, seed)
    new, old = tmp_path / 'new.mp4', tmp_path / 'old.mp4'
    bi._encode(frames, new, bi.FPS)
    _legacy_encode(frames, old, bi.FPS)
    hashes = _decoded_hashes(new, size)
    assert len(hashes) == count
    assert hashes == _decoded_hashes(old, size)


@needs_ffmpeg
def test_encode_raises_called_process_error_when_ffmpeg_fails(tmp_path):
    frames = _frames(64, 8, 4)
    with pytest.raises(subprocess.CalledProcessError):
        bi._encode(frames, tmp_path / 'missing' / 'out.mp4', bi.FPS)


class _FailingStdin:
    """1 回目の書き込みのあとで例外を出す stdin。"""

    def __init__(self, inner):
        self._inner = inner
        self._writes = 0

    def write(self, data):
        self._writes += 1
        if self._writes > 1:
            raise RuntimeError('書き込み途中の失敗')
        return self._inner.write(memoryview(data)[:1024])

    def __getattr__(self, name):
        return getattr(self._inner, name)


def _record_popen(monkeypatch, fail_stdin=False):
    started = []
    original = subprocess.Popen

    class Recorder(original):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            if fail_stdin and self.stdin is not None:
                self.stdin = _FailingStdin(self.stdin)
            started.append(self)

    monkeypatch.setattr(subprocess, 'Popen', Recorder)
    return started


class _BadFrame:
    def __array__(self, *args, **kwargs):
        raise RuntimeError('コマを配列にできない')


@needs_ffmpeg
def test_child_process_is_reaped_when_a_frame_fails(tmp_path, monkeypatch):
    started = _record_popen(monkeypatch)
    frames = _frames(64, 8, 5)
    frames.insert(4, _BadFrame())
    with pytest.raises(RuntimeError, match='コマを配列にできない'):
        bi._encode(frames, tmp_path / 'out.mp4', bi.FPS)
    assert all(proc.returncode is not None for proc in started)


@needs_ffmpeg
def test_child_process_is_reaped_when_writing_fails(tmp_path, monkeypatch):
    started = _record_popen(monkeypatch, fail_stdin=True)
    frames = _frames(64, 8, 6)
    # 連結方式は 1 回の書き込み（途中までしか届かず ffmpeg が失敗する）、逐次方式は 2 回目の書き込みで例外になる。
    # どちらでも例外を伝え、子プロセスを回収することを確かめる。
    try:
        bi._encode(frames, tmp_path / 'out.mp4', bi.FPS)
    except (RuntimeError, subprocess.CalledProcessError):
        pass
    assert started
    assert all(proc.returncode is not None for proc in started)


def test_empty_frames_raise_index_error(tmp_path):
    with pytest.raises(IndexError):
        bi._encode([], tmp_path / 'out.mp4', bi.FPS)
