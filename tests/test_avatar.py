import io
import math
import struct
import wave

from avatar_runtime import GestureTagFilter, voiced_onset, wav_duration, text_anchors

GESTURES = {'deny', 'palm_up', 'emphasis'}


def wav(segments, rate=24000):
    """segments: [(seconds, amplitude)] の正弦波を16bitモノラルWAVにする。"""
    frames = bytearray()
    for seconds, amplitude in segments:
        for i in range(round(seconds * rate)):
            frames += struct.pack('<h', round(amplitude * 32767 * math.sin(2 * math.pi * 220 * i / rate)))
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        w.writeframes(bytes(frames))
    return buf.getvalue()


def run(filter_, chunks):
    shown = ''.join(filter_.feed(c) for c in chunks) + filter_.finish()
    return shown, filter_.segments()


def test_tags_split_segments_and_are_hidden():
    shown, segments = run(GestureTagFilter(GESTURES), ['[deny]ちがうぜよ。', '[palm_up]写真は絵をもとにしちゅう。'])
    assert shown == 'ちがうぜよ。写真は絵をもとにしちゅう。'
    assert segments == [{'text': 'ちがうぜよ。', 'gesture': 'deny'},
                        {'text': '写真は絵をもとにしちゅう。', 'gesture': 'palm_up'}]


def test_tag_split_across_stream_chunks():
    shown, segments = run(GestureTagFilter(GESTURES), ['まあ', 'ね。[empha', 'sis]', 'これが大事。'])
    assert shown == 'まあね。これが大事。'
    assert segments == [{'text': 'まあね。', 'gesture': None}, {'text': 'これが大事。', 'gesture': 'emphasis'}]


def test_unknown_tag_is_dropped_and_ordinary_brackets_are_kept():
    shown, segments = run(GestureTagFilter(GESTURES), ['[wave]こんにちは。[1]番と[メモ]です。'])
    assert shown == 'こんにちは。[1]番と[メモ]です。'
    assert segments == [{'text': 'こんにちは。[1]番と[メモ]です。', 'gesture': None}]


def test_at_most_two_gestures():
    _, segments = run(GestureTagFilter(GESTURES), ['[deny]一。[palm_up]二。[emphasis]三。'])
    assert [s['gesture'] for s in segments] == ['deny', 'palm_up', None]
    assert ''.join(s['text'] for s in segments) == '一。二。三。'


def test_unclosed_bracket_is_flushed_at_end():
    shown, segments = run(GestureTagFilter(GESTURES), ['答えは[de'])
    assert shown == '答えは[de'
    assert segments == [{'text': '答えは[de', 'gesture': None}]


def test_empty_segment_from_trailing_tag_is_dropped():
    _, segments = run(GestureTagFilter(GESTURES), ['はい。[deny]'])
    assert segments == [{'text': 'はい。', 'gesture': None}]


def test_voiced_onset_skips_leading_silence():
    data = wav([(0.3, 0.0), (0.5, 0.5)])
    assert abs(voiced_onset(data) - 0.3) <= 0.011
    assert voiced_onset(wav([(0.2, 0.0)])) is None
    assert voiced_onset(wav([(0.2, 0.001)])) is None  # −60dB程度は無音扱い


def test_wav_duration():
    assert abs(wav_duration(wav([(1.25, 0.1)])) - 1.25) < 1e-6


def test_avatar_gestures_lists_manifest_tags(tmp_path, monkeypatch):
    import json
    import server
    (tmp_path / 'manifest.json').write_text(json.dumps({
        'poses': {'neutral': {}, 'deny': {}, 'cheek_smile': {}},
        'tags': {'deny': ['deny'], 'wave': ['wave'], 'smile': ['cheek_smile']}}), encoding='utf-8')
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'avatar_config', lambda: {'manifest': 'manifest.json'})
    assert server.avatar_gestures() == ['deny', 'wave', 'smile']


def test_every_built_gesture_has_a_hint():
    import server
    # tools/build_avatar_frame.py の TAGS
    built = ['deny', 'palm_up', 'emphasis', 'wave', 'hand_chest', 'shrug', 'think', 'fist', 'thanks', 'smile',
             'shy', 'cross_arms', 'surprised', 'troubled']
    assert set(built) <= set(server.GESTURE_HINTS)
    text = server.gesture_instruction(['deny', 'wave', 'smile'])
    assert '[wave]=' in text and '[smile]=' in text


def test_instruction_is_appended_to_existing_system_prompt():
    from server import with_instruction, gesture_instruction
    text = gesture_instruction(['deny'])
    assert '[deny]' in text and '最大2個' in text
    all_gestures = gesture_instruction(['deny', 'palm_up', 'emphasis'])
    assert '否定の言葉で始まる文には必ず[deny]' in all_gestures
    assert '例: [deny]' in all_gestures
    merged = with_instruction([{'role': 'system', 'content': 'ツンデレで話す。'}, {'role': 'user', 'content': 'やあ'}], text)
    assert merged[0] == {'role': 'system', 'content': 'ツンデレで話す。\n\n' + text}
    assert merged[1] == {'role': 'user', 'content': 'やあ'}
    assert with_instruction([{'role': 'user', 'content': 'やあ'}], text)[0] == {'role': 'system', 'content': text}


def test_text_anchors_place_gestures_by_spoken_characters_within_the_voiced_span():
    # 発話全体を読ませた声の中で、タグの位置を「タグより前の文字数 / 文字数」の割合で見積もる（句読点と空白は数えない）。
    segments = [{'text': 'はい、', 'gesture': None}, {'text': 'ちがう。', 'gesture': 'deny'},
                {'text': '……ほら！', 'gesture': 'palm_up'}, {'text': '', 'gesture': 'emphasis'}]
    first = wav([(0.5, 0), (2.0, 0.5), (0.5, 0)])
    second = wav([(0.2, 0), (1.0, 0.5)])
    anchors = text_anchors(segments, [('はい、ちがう。', first), ('……ほら！', second)])
    assert [a['gesture'] for a in anchors] == ['deny', 'palm_up']
    assert abs(anchors[0]['anchor'] - (0.5 + 2.0 * 2 / 5)) <= 0.011
    assert abs(anchors[1]['anchor'] - (3.0 + 0.2)) <= 0.011
    assert text_anchors([{'text': 'あ', 'gesture': 'deny'}], [('あ', wav([(0.3, 0)]))]) == []  # 無音は時刻不明 → 省略
