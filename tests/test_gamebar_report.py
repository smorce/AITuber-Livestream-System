from tools import gamebar_report as g
import json


def test_only_game_dvr_after_file_stabilizes(tmp_path, monkeypatch):
    path = tmp_path / g.PATTERN.replace('*', '2026-12-14 21-09-25')
    path.touch()
    end = g.datetime(2026, 12, 14, 21, 9, 40).astimezone()
    info = dict(duration='17.633266', tags=dict(artist='Microsoft Game DVR', creation_time=end.isoformat()))
    calls = []

    def probe(*args, **kwargs):
        calls.append(1)
        return json.dumps(dict(format=info))

    monkeypatch.setattr(g.subprocess, 'check_output', probe)
    seen = {}
    assert g.scan(tmp_path, tmp_path, seen) == ([], 0)
    assert not calls
    windows, pending = g.scan(tmp_path, tmp_path, seen)
    assert len(windows) == 1 and not pending
    assert g.scan(tmp_path, tmp_path, seen) == (windows, 0)
    assert len(calls) == 1
    info['tags']['artist'] = 'Other'
    assert g.window(path.name, info) is None
    t = int(end.timestamp()*1000)
    assert g.classify(t-13000, t-2000, windows) == '録画中'
    assert g.classify(t-17000, t-2000, windows) == '境界'
    assert g.classify(t+2000, t+5000, windows) == '録画記録なし'


def test_report_compares_completed_runs_only():
    events = []
    for start in [2000, 22000, 32000]:
        events.append(dict(run=start, kind='start', at=start, clips=['腕組み→待機.mp4']))
        if start == 2000:
            for kind in ['stall', 'gap']:
                events.append(dict(run=start, kind=kind, at=start+400, seconds=.3))
        events.append(dict(run=start, kind='end', reason='cancelled' if start==32000 else 'ended', at=start+3000))
    result = g.report(events, [dict(start=0, end=20000, duration=20000)])
    assert result['腕組み→待機.mp4', '録画中'] == [1, 1, 1, .3]
    assert result['腕組み→待機.mp4', '録画記録なし'] == [1, 0, 0, 0]
