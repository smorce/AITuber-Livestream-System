# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow>=11", "numpy>=2"]
# ///
"""切り替えのコマの並びを機械的に検査し、合否の表と、引っかかった所だけの拡大一覧を作る。

    uv run --link-mode=copy --no-project --with pillow --with numpy python -m tools.transition_report \
        --front 正面.png --pose 完成形.png --frames コマのフォルダ --out 出力フォルダ

コマのフォルダには NNN.png（重ねた後のコマ）と NNN_mask.npy（重ねた範囲）を、番号順に置く。
出力: report.md（合否と表）, result.json（同じ内容の機械用）, spots.png（引っかかった所の 元|重ねた後）。

合否:
- 不合格（ng）: 継ぎ目の段差・切れ（ng）、重ねた範囲の外の変化、腕の急な跳び、範囲のちらつき、
  最初のコマが正面と、最後のコマが完成形と合わない。
- 注意（warn）: 継ぎ目の小さいずれ（small）だけがある。
"""
import argparse
import json
from pathlib import Path

import numpy as np

from tools.bend_pose import arm_mask, grow
from tools.transition_qa import motion_issues, pose_gap, seam_issues, static_issues

END_SHIFT = 1.5     # 最後のコマと完成形のずれの許容（px）
END_DIFF = 12.0     # 位置を合わせても残る差の許容（RGB の差の合計の平均）
MERGE = 8           # これより近い指摘は 1 か所にまとめる（px）


def merge_spots(frame, issues):
    """近い指摘をまとめ、大きいものから残す。"""
    spots = []
    for issue in sorted(issues, key=lambda i: (i.level != 'ng', -i.size)):
        if any(abs(issue.x - s['x']) + abs(issue.y - s['y']) < MERGE for s in spots):
            continue
        spots.append({'frame': frame, 'x': issue.x, 'y': issue.y, 'size': round(issue.size, 1),
                      'kind': issue.kind, 'level': issue.level})
    return spots


def check_sequence(front, pose, frames, masks):
    """全部の検査をかけた結果（dict）。frames は重ねた後のコマ、masks は重ねた範囲。"""
    front = np.asarray(front, dtype=np.float64)
    rows, spots, reasons = [], [], []
    for i, (image, mask) in enumerate(zip(frames, masks)):
        image = np.asarray(image, dtype=np.float64)
        seams = seam_issues(front, image, mask)
        moved = static_issues(front, image, mask)
        found = merge_spots(i, seams)
        spots += found
        rows.append({'frame': i,
                     'seam_ng': sum(s['level'] == 'ng' for s in found),
                     'seam_small': sum(s['level'] == 'small' for s in found),
                     'max_size': max((s['size'] for s in found), default=0.0),
                     'static': len(moved)})
        if rows[-1]['seam_ng']:
            reasons.append(f'{i} コマ目: 継ぎ目の段差・切れ {rows[-1]["seam_ng"]} か所')
        if moved:
            reasons.append(f'{i} コマ目: 重ねた範囲の外が {len(moved)} 画素変わった')
    motion = [{'frame': i, 'kind': kind, 'size': round(size, 2)} for i, kind, size in motion_issues(masks)]
    for m in motion:
        reasons.append(f'{m["frame"]} コマ目: ' + ('腕が急に跳ぶ' if m['kind'] == 'jump' else '範囲の大きさがそのコマだけ変わる'))
    pose = np.asarray(pose, dtype=np.float64)
    region = grow((arm_mask(front, pose) > 0.5) | (np.asarray(masks[-1]) > 0.5), 3)
    end = pose_gap(np.asarray(frames[-1], dtype=np.float64), pose, region)._asdict()
    start = pose_gap(np.asarray(frames[0], dtype=np.float64), front, np.ones(front.shape[:2]))._asdict()
    for name, gap in (('最初のコマと正面', start), ('最後のコマと完成形', end)):
        if gap['shift'] >= END_SHIFT or gap['after'] > END_DIFF:
            reasons.append(f'{name}が合わない（ずれ {gap["shift"]:.1f}px、差 {gap["before"]:.1f}→{gap["after"]:.1f}）')
    small = any(r['seam_small'] for r in rows)
    verdict = 'ng' if reasons else ('warn' if small else 'ok')
    return {'verdict': verdict, 'reasons': reasons, 'frames': rows, 'motion': motion,
            'start': start, 'end': end, 'spots': spots}


VERDICT = {'ok': '合格', 'warn': '注意（小さいずれあり）', 'ng': '不合格'}


def write_report(result, frames, front, out, names=None):
    """report.md・result.json・spots.png を out に書く。"""
    from PIL import Image, ImageDraw, ImageFont

    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    names = names or [str(i) for i in range(len(frames))]
    saved = dict(result, names=names)               # 正解データに足すとき、番号からコマのファイルを引くため
    (out / 'result.json').write_text(json.dumps(saved, ensure_ascii=False, indent=1), encoding='utf-8')
    lines = [f'# 切り替えの検査: {VERDICT[result["verdict"]]}', '']
    lines += [f'- {r}' for r in result['reasons']] or ['- 問題なし']
    lines += ['', f'- 最初のコマと正面: ずれ {result["start"]["shift"]:.1f}px、差 {result["start"]["before"]:.1f}',
              f'- 最後のコマと完成形: ずれ {result["end"]["shift"]:.1f}px、差 {result["end"]["before"]:.1f}'
              f'（位置を合わせると {result["end"]["after"]:.1f}）', '',
              '| コマ | 段差・切れ | 小さいずれ | 最大(px) | 範囲外の変化 |', '|---|---|---|---|---|']
    lines += [f'| {names[r["frame"]]} | {r["seam_ng"]} | {r["seam_small"]} | {r["max_size"]} | {r["static"]} |'
              for r in result['frames']]
    if result['spots']:
        lines += ['', '引っかかった所の拡大は spots.png（左が元の絵、右が重ねた後。赤枠 = 不合格、橙枠 = 小さいずれ）。']
    (out / 'report.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')

    try:
        font = ImageFont.truetype('meiryo.ttc', 14)
    except OSError:
        font = None
    tiles = []
    front = np.asarray(front, dtype=np.float64)
    for n, spot in enumerate(result['spots'], 1):
        color = (220, 0, 0) if spot['level'] == 'ng' else (240, 150, 0)
        tile = Image.new('RGB', (300, 172), (255, 255, 255))
        for k, source in enumerate((front, np.asarray(frames[spot['frame']], dtype=np.float64))):
            box = (spot['x'] - 12, spot['y'] - 12, spot['x'] + 13, spot['y'] + 13)
            crop = Image.fromarray(np.uint8(np.clip(source, 0, 255))).crop(box).resize((150, 150), Image.NEAREST)
            ImageDraw.Draw(crop).rectangle([69, 69, 80, 80], outline=color, width=2)
            tile.paste(crop, (k * 150, 22))
        kind = '段差' if spot['kind'] == 'step' else '切れ'
        ImageDraw.Draw(tile).text((3, 3), f'{n}. {names[spot["frame"]]} {kind} {spot["size"]}px', fill=color, font=font)
        tiles.append(tile)
    if tiles:
        cols = 6
        sheet = Image.new('RGB', (cols * 300, (len(tiles) + cols - 1) // cols * 172), (255, 255, 255))
        for k, tile in enumerate(tiles):
            sheet.paste(tile, (k % cols * 300, k // cols * 172))
        sheet.save(out / 'spots.png')


def main():
    from PIL import Image

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--front', required=True)
    parser.add_argument('--pose', required=True)
    parser.add_argument('--frames', required=True)
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    size = Image.open(args.front).size

    def load(path):
        return np.asarray(Image.open(path).convert('RGB').resize(size, Image.LANCZOS), dtype=np.float64)

    paths = sorted(Path(args.frames).glob('[0-9][0-9][0-9].png'))
    frames = [load(p) for p in paths]
    masks = [np.load(p.with_name(p.stem + '_mask.npy')) for p in paths]
    front = load(args.front)
    result = check_sequence(front, load(args.pose), frames, masks)
    write_report(result, frames, front, args.out, names=[p.stem for p in paths])
    print(VERDICT[result['verdict']])
    for reason in result['reasons']:
        print(' -', reason)


if __name__ == '__main__':
    main()
