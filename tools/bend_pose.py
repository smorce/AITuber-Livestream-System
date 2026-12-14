"""身ぶりの絵の腕を、肘を軸に少し曲げたり手を動かしたりした差分を作る。

Codex に描き直させると色や手の大きさが変わるので、小さな動きは元の絵をゆがめて作る。
腕のまわりだけを動かし、肘から手先へ向かって効き目を強くする（肘は動かず、手が一番動く）。
"""
import numpy as np


def box_blur(values, radius):
    """縦横に幅 2*radius+1 の平均をとる。"""
    out = np.asarray(values, dtype=np.float64)
    width = 2 * radius + 1
    for axis in (0, 1):
        pad = [(0, 0)] * out.ndim
        pad[axis] = (radius + 1, radius)
        csum = np.pad(out, pad, mode='edge')
        np.cumsum(csum, axis=axis, out=csum)
        n = out.shape[axis]
        if axis == 0:
            out = (csum[width:n + width] - csum[:n]) / width
        else:
            out = (csum[:, width:n + width] - csum[:, :n]) / width
    return out


def grow(mask, radius):
    return box_blur(mask, radius) > 1e-6


def shrink(mask, radius):
    return box_blur(mask, radius) > 1 - 1e-6


def reach(seed, allowed):
    """allowed の中で seed からつながっている部分。"""
    seed = seed & allowed
    if seed.dtype == allowed.dtype == bool:
        if not seed.any():
            return seed
        try:
            import cv2
        except ImportError:
            pass
        else:
            if allowed.shape != seed.shape:
                allowed = np.broadcast_to(allowed, seed.shape)
            count, labels = cv2.connectedComponents(allowed.view(np.uint8), connectivity=8)
            hits = np.zeros(count, dtype=bool)
            hits[labels[seed]] = True
            return hits[labels]
    while True:
        more = grow(seed, 1) & allowed
        if (more == seed).all():
            return seed
        seed = more


def fill_holes(mask):
    outside = np.zeros_like(mask)
    outside[[0, -1], :] = outside[:, [0, -1]] = True
    return ~reach(outside, ~mask)


def arm_mask(frame, image, threshold=38, radius=6):
    """frame から描き変わった腕（手を含む）のマスク。

    描き直しでずれた髪や服の線は細いので、いったん radius だけ削ってから戻して取り除く（腕の本体）。
    肌の上に重なった手は輪郭の線しか変わらないので、腕の本体につながった線を閉じて中を埋めて加える。
    """
    changed = np.abs(image.astype(np.float64, copy=False) - frame).sum(axis=2) > threshold
    solid = grow(shrink(changed, radius), radius)
    if not solid.any():
        return solid.astype(np.float64)
    lines = reach(solid, grow(changed, 2) & grow(solid, 8 * radius))
    closed = shrink(grow(lines, radius), radius) | solid
    return fill_holes(closed).astype(np.float64)


def near_weight(mask, margin):
    """腕から margin までは 1、そこから外へ約 2*margin かけてなめらかに 0 になる重み（動いた手も覆う）。"""
    core = grow(mask > 0.5, 2 * margin)
    return box_blur(box_blur(core, margin // 2), margin // 2)


def along_weight(shape, pivot, tip):
    """肘(pivot)で 0、手(tip)で 1 になる、腕の向きに沿った重み（smoothstep）。"""
    h, w = shape
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float64)
    px, py = pivot
    ux, uy = tip[0] - px, tip[1] - py
    t = np.clip(((xs - px) * ux + (ys - py) * uy) / (ux * ux + uy * uy), 0, 1)
    return t * t * (3 - 2 * t), xs, ys


def sample(image, xs, ys):
    """双線形補間で image の (xs, ys) を読む。範囲外は端の色。"""
    h, w = image.shape[:2]
    xs = np.clip(xs, 0, w - 1)
    ys = np.clip(ys, 0, h - 1)
    x0 = np.minimum(xs.astype(int), w - 2)
    y0 = np.minimum(ys.astype(int), h - 2)
    fx = (xs - x0)[..., None]
    fy = (ys - y0)[..., None]
    top = image[y0, x0] * (1 - fx) + image[y0, x0 + 1] * fx
    bottom = image[y0 + 1, x0] * (1 - fx) + image[y0 + 1, x0 + 1] * fx
    return top * (1 - fy) + bottom * fy


def bend(image, mask, pivot, tip, angle, shift=(0, 0), margin=None):
    """肘 pivot を軸に、手 tip の側を angle 度（画像上で時計回りが正）回し、手を shift だけ動かす。

    image: (H, W, 3) の配列。mask: 腕の部分が 1 のマスク。margin: 腕のまわりで一緒に動かす幅。
    """
    if margin is None:
        margin = max(8, int(np.hypot(tip[0] - pivot[0], tip[1] - pivot[1]) * 0.12))
    along, xs, ys = along_weight(mask.shape, pivot, tip)
    weight = along * near_weight(mask, margin)
    # 出力の各点が、元の絵のどこから来たかを逆にたどる（重みは小さい動きなら出力側で近似できる）
    theta = -np.radians(angle) * weight
    dx, dy = xs - pivot[0], ys - pivot[1]
    cos, sin = np.cos(theta), np.sin(theta)
    src_x = pivot[0] + dx * cos - dy * sin - shift[0] * weight
    src_y = pivot[1] + dx * sin + dy * cos - shift[1] * weight
    return sample(image.astype(np.float64, copy=False), src_x, src_y)
