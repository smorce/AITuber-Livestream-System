"""性能の退行を決定的に防ぐ検査（ベンチは実行しない）。"""
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
# `git show fa859d2:avatar/rose/videos/videos.json | wc -c`
VIDEOS_JSON_BYTES_FA859D2 = 2043476
AREAS = {
    'avatar-core': 'avatar_core.bench.cjs',
    'avatar-player': 'avatar_player.bench.cjs',
    'tv': 'tv.bench.cjs',
    'runtime': 'runtime_bench.py',
    'server': 'server_bench.py',
    'tools-analysis': 'tools_analysis_bench.py',
    'tools-image': 'tools_image_bench.py',
}


def test_videos_json_size():
    size = (ROOT / 'avatar/rose/videos/videos.json').stat().st_size
    assert size <= VIDEOS_JSON_BYTES_FA859D2 * 1.1


def test_bench_files_declare_their_area():
    for area, name in AREAS.items():
        source = (ROOT / 'bench' / name).read_text(encoding='utf-8')
        found = set(re.findall(r"""area['"]?\s*[:=]\s*['"]([a-z-]+)['"]""", source))
        assert found == {area}, (name, found)


def test_baseline_has_all_areas():
    baseline = json.loads((ROOT / 'docs/perf/baseline.json').read_text(encoding='utf-8'))
    assert set(AREAS) <= set(baseline['areas'])


def test_baseline_modes_and_areas():
    for name, quick in [('baseline.json', False), ('baseline-quick.json', True)]:
        baseline = json.loads((ROOT / 'docs/perf' / name).read_text(encoding='utf-8'))
        assert baseline['quick'] is quick
        assert set(baseline['areas']) == set(AREAS)
