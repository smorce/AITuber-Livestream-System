import io
import math
import struct
import wave

from avatar_runtime import GestureTagFilter, fill_gestures, spoken_length, voiced_onset, wav_duration, text_anchors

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


def test_at_most_six_gestures():
    _, segments = run(GestureTagFilter(GESTURES), ['[deny]一。[palm_up]二。[emphasis]三。[deny]四。[palm_up]五。[emphasis]六。[deny]七。'])
    assert [s['gesture'] for s in segments] == ['deny', 'palm_up', 'emphasis', 'deny', 'palm_up', 'emphasis', None]
    assert ''.join(s['text'] for s in segments) == '一。二。三。四。五。六。七。'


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
    assert '[deny]' in text and '最大6個' in text and '最大2個' not in text
    assert '違う身ぶり' in text and '300文字' in text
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


ALL = ['wave', 'deny', 'palm_up', 'emphasis', 'hand_chest', 'shrug', 'think', 'fist', 'thanks', 'cross_arms',
       'shy', 'surprised', 'troubled', 'smile']
# 約150文字（声になる文字）の長い返答。句読点で節に分かれる。
LONG = ('この街の魅力はたくさんあるけれど、まずは歴史と新しさが同じ通りに並んでいるところね。'
        '古いお寺のすぐ隣に、ガラス張りのビルが建っていたりするの。'
        '例えば朝は市場でごはんを食べて、昼は美術館を回って、夜は高い展望台から明かりを眺める、なんて一日も作れるわ。'
        '大事なのは、電車がとても便利だから、行きたい場所を欲張っても移動に困らないことよ。'
        '私はね、路地の小さな喫茶店を見つけるのが一番好きなの。')


def gestures_of(segments):
    return [s['gesture'] for s in segments if s['gesture']]


def starts(segments):
    position, out = 0, []
    for s in segments:
        if s['gesture']:
            out.append(position)
        position += spoken_length(s['text'])
    return out


def test_fill_adds_distinct_spaced_gestures_to_a_long_reply_without_tags():
    segments = fill_gestures([{'text': LONG, 'gesture': None}], ALL, 20.0)
    assert ''.join(s['text'] for s in segments) == LONG  # 本文は変えない
    names = gestures_of(segments)
    assert 3 <= len(names) <= 6 and len(set(names)) == len(names)
    assert set(names) <= {'palm_up', 'emphasis', 'hand_chest', 'think'}  # 感情を決めつける身ぶりは補わない
    gap = 3.0 * spoken_length(LONG) / 20.0
    points = starts(segments)
    assert points[0] == 0 and all(b - a >= gap for a, b in zip(points, points[1:]))


def test_fill_prefers_cues_but_never_repeats_a_cued_gesture():
    # 「私」で始まる節が続いても、hand_chest は1回だけ。残りは使っていない身ぶりで埋める
    text = ''.join(f'私はね、{w}がとても好きで、毎週のように通っているのよ。' for w in ['川辺の散歩道', '古い本屋さん', '小さな喫茶店', '静かな公園'])
    segments = fill_gestures([{'text': text, 'gesture': None}], ALL, 20.0)
    names = gestures_of(segments)
    assert names[0] == 'hand_chest' and names.count('hand_chest') == 1 and len(set(names)) == len(names) >= 3


def test_fill_keeps_explicit_tags_and_spreads_around_them():
    head, tail = LONG[:20], LONG[20:]
    explicit = [{'text': head, 'gesture': 'smile'}, {'text': tail, 'gesture': None}]
    segments = fill_gestures(explicit, ALL, 22.0)
    assert segments[0] == {'text': head, 'gesture': 'smile'}
    assert ''.join(s['text'] for s in segments) == LONG
    assert len(set(gestures_of(segments))) >= 4


def test_fill_treats_repeated_and_clustered_tags_as_too_few():
    # 同じ身ぶりが冒頭に固まっているだけなら、後半に別の身ぶりを補う
    explicit = [{'text': 'ねえ、', 'gesture': 'palm_up'}, {'text': 'ほら、', 'gesture': 'palm_up'}, {'text': LONG, 'gesture': None}]
    segments = fill_gestures(explicit, ALL, 21.0)
    assert segments[0] == explicit[0] and segments[1] == {'text': 'ほら、', 'gesture': None}  # 続く同じタグは1つにまとめる
    assert len(set(gestures_of(segments))) >= 3
    assert len(gestures_of(segments)) <= 6
    assert max(starts(segments)) > spoken_length(LONG) / 2


def test_fill_collapses_a_run_of_six_identical_tags():
    pieces = LONG.split('。')[:6]
    explicit = [{'text': t + '。', 'gesture': 'emphasis'} for t in pieces]
    explicit[-1]['text'] += '。'.join(LONG.split('。')[6:])
    segments = fill_gestures(explicit, ALL, 21.0)
    assert ''.join(s['text'] for s in segments) == ''.join(s['text'] for s in explicit)
    names = gestures_of(segments)
    assert names[0] == 'emphasis' and names.count('emphasis') == 1 and len(set(names)) >= 3


def test_fill_leaves_short_or_well_tagged_replies_alone():
    short = [{'text': '[今日は]いい天気ね。散歩でもしようかしら。', 'gesture': None}]
    assert fill_gestures(short, ALL, 4.0) == short
    tagged = [{'text': t, 'gesture': g} for t, g in zip(LONG.split('。')[:4], ['palm_up', 'emphasis', 'hand_chest', 'think'])]
    tagged[-1]['text'] += '。' + '。'.join(LONG.split('。')[4:])
    assert fill_gestures(tagged, ALL, 20.0) == tagged
    assert fill_gestures([{'text': LONG, 'gesture': None}], ['deny', 'shy'], 20.0) == [{'text': LONG, 'gesture': None}]


def test_fill_options_are_validated():
    import pytest
    with pytest.raises(ValueError, match='gesture_interval_seconds'):
        fill_gestures([{'text': LONG, 'gesture': None}], ALL, 20.0, {'gesture_interval_seconds': 0})


def test_alternatives_are_collected_from_a_fragmented_stream_without_touching_text_or_limits():
    # 末尾の予備候補は区間を切らず、表示にも読み上げにも出ず、身ぶりの上限にも数えない
    tags = GestureTagFilter(GESTURES)
    chunks = ['[deny]ちがう', 'わ。', *(f'[emphasis]{i}。[palm_up]{i}。' for i in range(3)), '[al', 't_palm', '_up][alt_xyz]',
              '[alt_deny][alt_palm_up][alt_emphasis]']
    shown, segments = run(tags, chunks)
    assert shown == 'ちがうわ。0。0。1。1。2。2。'
    assert len(gestures_of(segments)) == 6
    assert segments[0]['candidates'] == ['palm_up', 'deny', 'emphasis']  # 登録外は捨て、重複はまとめる
    assert all('candidates' not in s for s in segments[1:])
    assert segments[-1]['text'] == '2。'


def test_alternatives_are_capped_and_absent_when_not_given():
    names = ['deny', 'palm_up', 'emphasis', 'wave', 'smile']
    _, segments = run(GestureTagFilter(names), ['ねえ。' + ''.join(f'[alt_{g}]' for g in names)])
    assert segments == [{'text': 'ねえ。', 'gesture': None, 'candidates': names[:4]}]
    _, plain = run(GestureTagFilter(names), ['[deny]ちがう。'])
    assert plain == [{'text': 'ちがう。', 'gesture': 'deny'}]


def test_text_anchors_attach_unscheduled_candidates_to_the_first_anchor():
    segments = [{'text': 'ちがう。', 'gesture': 'deny', 'candidates': ['deny', 'smile', 'think']},
                {'text': 'ほらね。', 'gesture': 'think'}]
    voice = wav([(0.1, 0), (1.0, 0.5)])
    anchors = text_anchors(segments, [('ちがう。ほらね。', voice)])
    assert anchors[0]['candidates'] == ['smile'] and 'candidates' not in anchors[1]
    segments[0]['candidates'] = ['deny', 'think']
    assert all('candidates' not in a for a in text_anchors(segments, [('ちがう。ほらね。', voice)]))


def test_fill_prefers_unused_llm_candidates_and_keeps_them_on_the_first_segment():
    segments = fill_gestures([{'text': LONG, 'gesture': None, 'candidates': ['smile', 'shy']}], ALL, 20.0)
    assert ''.join(s['text'] for s in segments) == LONG
    assert segments[0]['candidates'] == ['smile', 'shy']
    assert all('candidates' not in s for s in segments[1:])
    names = gestures_of(segments)
    assert names[:2] == ['smile', 'shy'] and len(set(names)) == len(names) >= 3  # 残りは説明向きの身ぶりで補う
    anchors = text_anchors(segments, [(LONG, wav([(20.0, 0.5)], rate=8000))])
    assert [a['gesture'] for a in anchors] == names and 'candidates' not in anchors[0]  # 全部使ったので残りなし


def test_fill_uses_candidates_when_no_explanatory_gesture_is_registered():
    # 説明向きの身ぶりが無くても、LLMの予備候補があれば長い返答に補う。短い返答は候補を付けたまま変えない
    segments = fill_gestures([{'text': LONG, 'gesture': None, 'candidates': ['shy']}], ['deny', 'shy'], 20.0)
    assert gestures_of(segments)[0] == 'shy'
    short = [{'text': 'ねえ。', 'gesture': None, 'candidates': ['shy']}]
    assert fill_gestures(short, ['shy'], 3.0) == short
    assert fill_gestures([{'text': LONG, 'gesture': None, 'candidates': ['wave']}], ['deny', 'shy'], 20.0) == \
        [{'text': LONG, 'gesture': None, 'candidates': ['wave']}]  # 登録外の候補は使わない


def test_instruction_asks_for_alternatives_with_registered_examples_only():
    from server import gesture_instruction
    text = gesture_instruction(['smile', 'think', 'deny'])
    assert '[alt_身ぶり名]' in text and '例: [alt_smile][alt_think]' in text and '2〜4個' in text
    assert 'あいさつ・否定・驚き・お礼' in text and '返答全体を通して当てはまる場合を除き' in text
    assert '[alt_wave]' not in gesture_instruction(['deny'])


def test_alternative_example_puts_explanatory_gestures_first_for_the_real_avatar():
    # 実アバターの登録順（wave が先頭）のまま例を作ると、説明の途中で手を振る候補が選ばれた
    from server import alternative_instruction
    assert '例: [alt_palm_up][alt_hand_chest]' in alternative_instruction(ALL)
    assert '例: [alt_think][alt_emphasis]' in alternative_instruction(['wave', 'deny', 'emphasis', 'think'])
    assert '例: [alt_shrug]）' in alternative_instruction(['wave', 'deny', 'shrug'])  # 場面だけの身ぶりは例に出さない
    assert '例: [alt_wave][alt_deny]' in alternative_instruction(['wave', 'deny'])  # それしか無いときだけ使う


def test_alternatives_only_reply_uses_the_first_candidate_when_long_enough():
    # 予備だけ書いて本文のタグが無い返答は、6秒を超えれば最初の候補を声の出る最初の区間に付ける
    reply = [{'text': '…', 'gesture': None, 'candidates': ['smile', 'think']}, {'text': 'そうね、楽しかったわ。', 'gesture': None}]
    used = fill_gestures(reply, ['smile', 'think'], 7.0)
    assert [s['gesture'] for s in used] == [None, 'smile'] and used[0]['candidates'] == ['smile', 'think']
    assert fill_gestures(reply, ['smile', 'think'], 6.0) == reply  # 短い返答は変えない
    assert fill_gestures(reply, ['smile', 'think'], 7.0, {'gesture_alt_only_min_seconds': 8.0}) == reply
    tagged = [{'text': 'ちがう。', 'gesture': 'deny', 'candidates': ['smile']}]
    assert fill_gestures(tagged, ['deny', 'smile'], 7.0) == tagged  # 本文のタグがあれば足さない
    anchors = text_anchors(used, [('…そうね、楽しかったわ。', wav([(1.0, 0.5)]))])
    assert [(a['gesture'], a.get('candidates')) for a in anchors] == [('smile', ['think'])]
