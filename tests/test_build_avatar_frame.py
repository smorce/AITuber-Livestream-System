from tools import build_avatar_frame as baf


def test_round_mouths_use_the_same_face_i():
    mouths = {'closed': 'nod_mouth_closed.png', 'i': 'nod_mouth_i.png', 'u': 'nod_mouth_u.png', 'o': 'nod_mouth_o.png'}
    assert baf.round_as_i(mouths) == {'closed': 'nod_mouth_closed.png', 'i': 'nod_mouth_i.png',
                                      'u': 'nod_mouth_i.png', 'o': 'nod_mouth_i.png'}


def test_round_mouths_stay_when_the_face_has_no_i():
    mouths = {'closed': 'mouth_closed.png', 'u': 'mouth_u.png'}
    assert baf.round_as_i(mouths) == mouths
