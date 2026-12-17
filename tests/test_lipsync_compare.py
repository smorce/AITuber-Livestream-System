import math
import shutil
import subprocess

import pytest

from tools.lipsync_compare import measure as m


def beep(rate, at, seconds=0.08, amplitude=0.5):
    start = round(at * rate)
    return {start + i: amplitude * math.sin(2 * math.pi * 1000 * i / rate) for i in range(round(seconds * rate))}


def track(rate, seconds, *parts):
    samples = [0.0] * round(seconds * rate)
    for part in parts:
        for i, v in part.items():
            samples[i] = v
    return samples


def test_flash_onsets_are_first_and_last_rising_edges():
    levels = [0] * 30 + [255] * 5 + [0] * 100 + [255] * 5 + [0] * 20
    assert m.video_claps(levels, 60) == pytest.approx((30 / 60, 135 / 60))


def test_flash_ignores_dim_frames():
    levels = [0] * 10 + [60] * 3 + [0] * 10 + [250] * 4 + [0] * 30 + [240] * 4 + [0] * 5
    assert m.video_claps(levels, 60) == pytest.approx((23 / 60, 57 / 60))


def test_beep_onsets_skip_speech_between_beeps():
    rate = 48000
    speech = {i: 0.4 * math.sin(i / 7) for i in range(round(1.5 * rate), round(3.0 * rate))}
    samples = track(rate, 4.5, beep(rate, 0.5), speech, beep(rate, 3.6))
    first, last = m.audio_claps(samples, rate)
    assert first == pytest.approx(0.5, abs=0.002)
    assert last == pytest.approx(3.6, abs=0.002)


def test_missing_clap_is_an_error():
    with pytest.raises(m.ClapError):
        m.video_claps([0] * 50 + [255] * 3 + [0] * 50, 60)
    with pytest.raises(m.ClapError):
        m.audio_claps([0.0] * 48000, 48000)


def test_offsets_say_how_far_audio_trails_video():
    result = m.offsets((1.0, 5.0), (1.12, 5.13))
    assert result['start'] == pytest.approx(0.12)
    assert result['end'] == pytest.approx(0.13)
    assert result['drift'] == pytest.approx(0.01)


def test_shift_filter_moves_audio_onto_the_flash():
    # 音が 0.12 秒遅い → 頭を 0.12 秒削る。音が早い → 0.05 秒遅らせる。
    assert m.shift_filter(0.12) == 'atrim=start=0.120000,asetpts=PTS-STARTPTS'
    assert m.shift_filter(-0.05) == 'adelay=50.000:all=1'
    assert m.shift_filter(0.0) == 'anull'


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='ffmpeg が必要')
@pytest.mark.parametrize('late', [0.12, -0.05])
def test_process_lines_up_a_recording_whose_audio_is_off(tmp_path, late):
    # ブラウザの録画と同じ webm（VP8・Opus）。白い四角は 1.0 秒と 4.0 秒、ピッはそれより late 秒あと。
    x, y, w, h = m.BOX
    flash = "between(t,1,1.1)+between(t,4,4.1)"
    beep = f"between(t,{1 + late},{1.08 + late})+between(t,{4 + late},{4.08 + late})"
    raw = tmp_path / 'raw.webm'
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y',
                    '-f', 'lavfi', '-i', f'color=c=black:s={m.WIDTH}x{m.HEIGHT}:r=60:d=5.5',
                    '-f', 'lavfi', '-i', 'sine=f=1000:r=48000:d=5.5',
                    '-vf', f"drawbox=x={x}:y={y}:w={w}:h={h}:c=white:t=fill:enable='{flash}'",
                    '-af', f"volume=volume='if({beep},4,0)':eval=frame",
                    '-c:v', 'libvpx', '-b:v', '1M', '-c:a', 'libopus', str(raw)], check=True)
    result = m.process(raw, tmp_path / 'out.mp4', tmp_path)
    assert result['before']['start'] == pytest.approx(late, abs=1 / 60 + 0.005)
    assert result['verified'], result
    assert (tmp_path / 'out.mp4').stat().st_size > 0


def test_cache_key_changes_with_text_and_voice_settings():
    cfg = {'model': 'm', 'seed': 42, 'instructions': 'x', 'reference_audio': 'r.wav', 'base_url': 'http://a'}
    key = m.cache_key('こんにちは', cfg)
    assert key == m.cache_key('こんにちは', {**cfg, 'base_url': 'http://b', 'timeout_seconds': 9})
    assert key != m.cache_key('こんばんは', cfg)
    assert key != m.cache_key('こんにちは', {**cfg, 'seed': 1})
    assert key != m.cache_key('こんにちは', {**cfg, 'duration_scale': 0.9})
