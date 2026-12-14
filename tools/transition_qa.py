"""切り替えのコマ（元の絵に別の絵の一部を重ねたもの）のずれを機械的に見つける。

- 継ぎ目: 重ねた範囲の縁で、元の絵の線が重ねた絵の線とつながっているか
  - step（段差）: 縁のすぐ内側の絵が、元の絵を何 px かずらしたものになっている
  - cut（切れ）: 元の絵の線が縁を越えて続くはずなのに、内側で途切れている
- 不動部: 重ねた範囲の外が元の絵のままか（顔のガタつき・揺れ）

level は ng（目に見えるずれ）と small（2px 前後。暗い所では見えにくいが、ピクセル単位では合っていない）。
"""
from collections import namedtuple

import numpy as np

from tools.bend_pose import box_blur, grow, shrink

FAR = 10.0      # 近くに相手の線がないときのずれ（px）
SEARCH = 4      # 段差として探すずれの最大（px）
WINDOW = 5      # 段差を測る窓の半径（px）

Issue = namedtuple('Issue', 'x y size kind level')

def line_map(image, radius=3, drop=20):
    """アニメ絵の線（まわりより暗い細い所）。"""
    lum = image.astype(np.float64).mean(axis=2)
    return lum < box_blur(lum, radius) - drop


def nearest(points, targets, limit=FAR):
    """points の各点から targets（真偽の画像）の一番近い点までの距離。limit で打ち切る。"""
    ty, tx = np.nonzero(targets)
    if not len(points):
        return np.zeros(0)
    if not len(tx):
        return np.full(len(points), limit)
    out = np.empty(len(points))
    for s in range(0, len(points), 512):
        p = points[s:s + 512]
        d2 = (p[:, :1] - tx[None, :]) ** 2 + (p[:, 1:] - ty[None, :]) ** 2
        out[s:s + 512] = np.sqrt(d2.min(axis=1))
    return np.minimum(out, limit)


def shift_field(original, composite, mask, window=WINDOW, search=SEARCH):
    """重ねた範囲の各点で、内側の絵が元の絵を何 px ずらしたものに一番近いか。

    返り値は (横のずれ dx, 縦のずれ dy, ずらさないときの差, 一番合うずれでの差)。内側の絵は元の絵を
    (dx, dy) だけ動かした位置の絵 original[y+dy, x+dx] に近い。差は窓の中の重ねた範囲だけで測る。
    同じくらい合うずれが複数あるときは小さいほうを採る（まっすぐな線の向きに沿ったずれは決まらないため）。
    """
    hard = (mask > 0.5).astype(np.float64)
    cover = np.maximum(box_blur(hard, window), 1e-6)
    pad = np.pad(original.astype(np.float64), ((search, search), (search, search), (0, 0)), mode='edge')
    h, w = hard.shape
    best = np.full(hard.shape, np.inf)
    best_dx = np.zeros(hard.shape)
    best_dy = np.zeros(hard.shape)
    zero = None
    shifts = sorted(((dx, dy) for dy in range(-search, search + 1) for dx in range(-search, search + 1)),
                    key=lambda s: np.hypot(*s))
    for dx, dy in shifts:
        moved = pad[search + dy:search + dy + h, search + dx:search + dx + w]
        error = box_blur(((composite - moved) ** 2).sum(axis=2) * hard, window) / cover
        if zero is None:
            zero = error
        better = error < best * 0.98            # 2% 以上よく合うときだけ大きいずれに乗りかえる
        best = np.where(better, error, best)
        best_dx = np.where(better, dx, best_dx)
        best_dy = np.where(better, dy, best_dy)
    return best_dx, best_dy, zero, best


def texture(image, mask, window=WINDOW):
    """窓の中の重ねた範囲での明るさのばらつき（分散）。平らな所ではずれを測れない。"""
    hard = (mask > 0.5).astype(np.float64)
    cover = np.maximum(box_blur(hard, window), 1e-6)
    lum = image.astype(np.float64).mean(axis=2)
    mean = box_blur(lum * hard, window) / cover
    return box_blur(lum ** 2 * hard, window) / cover - mean ** 2


def measured_steps(original, composite, mask, gain=3.0, flat=10.0, visible=350.0):
    """縁の内側 2px で、きれいなずれとして測れた所 (dx, dy, その所の真偽)。条件は seam_issues の step を参照。"""
    original = original.astype(np.float64)
    composite = composite.astype(np.float64)
    hard = mask > 0.5
    inner = hard & ~shrink(hard, 2)
    dx, dy, zero, best = shift_field(original, composite, mask)
    crossing = texture(original, 1.0 - hard) >= flat        # 縁のすぐ外に、内側へ続くべき模様がある
    explained = (inner & crossing & (zero >= visible) & (zero >= gain * np.maximum(best, 1.0))
                 & (texture(composite, mask) >= flat))
    return dx, dy, explained


def seam_issues(original, composite, mask, ng=2.5, small=2.0, gain=3.0, cross=1.5, tol=2.5, flat=10.0,
                visible=350.0):
    """継ぎ目のずれ（Issue の一覧）。

    step: 縁の内側 2px で、元の絵を small px 以上ずらすと差が gain 倍以上へる所。ng px 以上なら ng。
    重ねた絵がほぼ平ら（分散 flat 未満）な所は、ずらして合っても意味がないので段差にしない。
    縁のすぐ外の元の絵が平らな所も、つながるべき模様がない（範囲の中で腕が動いただけ）ので段差にしない。
    元の絵との差が visible 未満（RGB 各色でおよそ 10 段階未満）の所は、ずれていても目に見えないので段差にしない。
    cut: 縁のすぐ外の元の絵の線が、元の絵では内側へ続いている（cross px 以内）のに、重ねた絵の内側には
    tol px 以内に線がない所。腕の輪郭がふさぐ（腕の後ろに隠れる）場合は近くに線があるので数えない。
    段差として説明できる所（の近く）は cut にしない。
    """
    original = original.astype(np.float64)
    composite = composite.astype(np.float64)
    hard = mask > 0.5
    outer = grow(hard, 1) & ~hard
    inner = hard & ~shrink(hard, 2)
    dx, dy, explained = measured_steps(original, composite, mask, gain, flat, visible)
    size = np.hypot(dx, dy)
    issues = []
    ys, xs = np.nonzero(explained & (size >= small))
    for x, y in zip(xs, ys):
        issues.append(Issue(int(x), int(y), float(size[y, x]), 'step', 'ng' if size[y, x] >= ng else 'small'))
    before, after = line_map(original), line_map(composite)
    ys, xs = np.nonzero(before & outer)
    points = np.stack([xs, ys], axis=1)
    points = points[nearest(points, before & inner) <= cross]
    dist = nearest(points, after & inner)
    near_step = grow(explained, 2)
    for (x, y), d in zip(points, dist):
        if d > tol and not near_step[y, x]:
            issues.append(Issue(int(x), int(y), float(d), 'cut', 'ng'))
    return issues


def static_issues(original, composite, mask, tol=36, margin=2):
    """重ねた範囲（と縁の margin px）の外で、元の絵から変わった所。tol は RGB の差の合計。"""
    outside = ~grow(mask > 0.02, margin)
    diff = np.abs(composite.astype(np.float64) - original).sum(axis=2)
    ys, xs = np.nonzero(outside & (diff > tol))
    return [(int(x), int(y), float(diff[y, x])) for x, y in zip(xs, ys)]


def motion_issues(masks, factor=3.0, floor=4.0, area_tol=0.2):
    """コマの並び（重ねた範囲のマスク）で、腕が急に跳ぶ所と、範囲の大きさがそのコマだけ変わる所。

    jump: 範囲の重心の移動が、全体の移動の中央値の factor 倍（最低 floor px）を超えたコマ。size は移動 px。
    flicker: 前後のコマの面積がそろっているのに、そのコマだけ area_tol 以上はなれたコマ（ちらつき・手の大きさの変化）。
    size は差の割合。返り値は (コマの番号, kind, size) の一覧。
    """
    centers, areas = [], []
    for mask in masks:
        weight = np.asarray(mask, dtype=np.float64)
        ys, xs = np.ogrid[:weight.shape[0], :weight.shape[1]]
        area = weight.sum()
        areas.append(area)
        centers.append((float((xs * weight).sum() / area), float((ys * weight).sum() / area)) if area else None)
    issues = []
    moves = [(i + 1, float(np.hypot(b[0] - a[0], b[1] - a[1])))
             for i, (a, b) in enumerate(zip(centers, centers[1:])) if a and b]   # 何も重ねていないコマは数えない
    if moves:
        limit = max(floor, factor * float(np.median([m for _, m in moves])))
        issues += [(i, 'jump', m) for i, m in moves if m > limit]
    for i in range(1, len(areas) - 1):
        before, after = areas[i - 1], areas[i + 1]
        if not (before and after) or abs(before / after - 1) > area_tol:
            continue                      # 前後どうしが食い違う所は、そのコマだけの変化とは言えない
        around = (before + after) / 2
        if abs(areas[i] / around - 1) > area_tol:
            issues.append((i, 'flicker', abs(areas[i] / around - 1)))
    return sorted(issues)


Gap = namedtuple('Gap', 'shift before after')


def pose_gap(image, target, region, search=6):
    """最後のコマ image と完成形 target のずれ。region（腕のあたり）の中だけで、
    image を何 px ずらすと target に一番合うかを探す。before/after はずらす前後の差（RGB の差の合計の平均）。"""
    image = image.astype(np.float64)
    target = target.astype(np.float64)
    ys, xs = np.nonzero(np.asarray(region) > 0.5)
    if not len(ys):
        return Gap(0.0, 0.0, 0.0)

    height, width = image.shape[:2]
    if len(ys) == height * width:
        def diff(dx, dy):
            moved = np.roll(image, (dy, dx), axis=(0, 1))
            return float(np.abs(moved - target).sum(axis=2).mean())
    else:
        # np.roll と同じ端の折り返しで、検査範囲の画素だけを引く。
        selected = target[ys, xs]

        def diff(dx, dy):
            moved = image[(ys - dy) % height, (xs - dx) % width]
            return float(np.abs(moved - selected).sum(axis=1).mean())

    before = diff(0, 0)
    best = (before, 0, 0)
    for dy in range(-search, search + 1):
        for dx in range(-search, search + 1):
            d = diff(dx, dy)
            if d < best[0] * 0.98:
                best = (d, dx, dy)
    after, dx, dy = best
    return Gap(float(np.hypot(dx, dy)), before, after)
