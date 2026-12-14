"""検査で見つかったずれを、種類ごとに機械的に直す。

段差（step）: 継ぎ目のすぐ内側の絵が、元の絵から (dx, dy) ずれている。
  → 測ったずれの分だけ、内側の絵を縁で引きもどす。引きもどす量は縁で 1、内側へ reach px かけて 0 にする
    （腕の本体は動かさず、継ぎ目のまわりだけ線を元の絵へなめらかにつなぐ）。
"""
import numpy as np

from tools.bend_pose import box_blur, sample
from tools.transition_qa import measured_steps


def spread(values, known, allowed, reach):
    """known の所の値を、allowed の中で 1px ずつ外へ広げる。返り値は (広げた値, known からの距離)。"""
    values = np.where(known[..., None], values, 0.0)
    distance = np.where(known, 0.0, np.inf)
    for step in range(1, reach + 1):
        weight = box_blur(known, 1)
        ring = (weight > 1e-6) & ~known & allowed
        if not ring.any():
            break
        around = box_blur(values, 1)
        expanded = around[ring] / np.maximum(weight[ring, None], 1e-9)
        if step == 1:
            # 最初の書き込みで、従来の np.where と同じ結果型に揃える。
            values = values.astype(np.result_type(values, expanded), copy=False)
        values[ring] = expanded
        distance[ring] = step
        known = known | ring
    return values, distance


def snap_steps(original, composite, mask, reach=12, smooth=3):
    """継ぎ目の段差を閉じた絵。段差のない所はそのまま返す。"""
    composite = np.asarray(composite, dtype=np.float64)
    dx, dy, found = measured_steps(original, composite, mask)
    if not found.any():
        return composite.copy()
    weight = found.astype(np.float64)
    cover = np.maximum(box_blur(weight, smooth), 1e-9)
    along = np.stack([box_blur(dx * weight, smooth) / cover, box_blur(dy * weight, smooth) / cover], axis=2)
    field, distance = spread(along, found, mask > 0.5, reach)
    strength = np.clip(1 - distance / reach, 0, 1)
    ys, xs = np.nonzero(strength > 0)
    weight = strength[ys, xs]
    moved = sample(composite, xs - field[ys, xs, 0] * weight, ys - field[ys, xs, 1] * weight)
    result = composite.copy()
    result[ys, xs] = moved
    return result
