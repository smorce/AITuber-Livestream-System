"""復号の計測（bench/decode_bench/index.html）に使う動画を .runtime/decode-bench/ に用意する。

orig は素材のコピー、nob は同じ設定（crf 16・キーフレーム 24 コマごと・yuv420p）で B フレームだけ 0 にして作り直したもの。
nob が見た目で元と区別できないことを SSIM で確かめて表示する。素材（avatar/rose/videos）は書き換えない。
"""
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'avatar/rose/videos'
OUT = ROOT / '.runtime/decode-bench'
# 流して測る動画（止まりが記録に多かった3本）と、同時に頭出しして負荷をかける動画。
ACTIVE = ['待機→腕組み.mp4', '待機→困り顔.mp4', '説明→待機.mp4']
OTHERS = ['腕組み→腕組み_話す2.mp4', '腕組み→待機.mp4', '困り顔→困り顔_話す2.mp4', '困り顔→待機.mp4',
          '待機→説明.mp4', '説明→説明_話す2.mp4', '待機→胸に手.mp4', '胸に手→待機.mp4']


def encode_without_bframes(src, dst):
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(src), '-c:v', 'libx264', '-crf', '16', '-g', '24',
                    '-bf', '0', '-pix_fmt', 'yuv420p', '-an', str(dst)], check=True)


def ssim(a, b):
    result = subprocess.run(['ffmpeg', '-v', 'info', '-i', str(a), '-i', str(b), '-lavfi', 'ssim', '-f', 'null', '-'],
                            capture_output=True, text=True, encoding='utf-8', errors='replace', check=True)
    match = re.search(r'All:([0-9.]+)', result.stderr)
    return float(match.group(1)) if match else None


def main():
    report = {}
    for kind in ('orig', 'nob'):
        (OUT / kind).mkdir(parents=True, exist_ok=True)
    for name in ACTIVE + OTHERS:
        src = SOURCE / name
        orig, nob = OUT / 'orig' / name, OUT / 'nob' / name
        shutil.copyfile(src, orig)
        encode_without_bframes(src, nob)
        report[name] = {'ssim': ssim(src, nob), 'bytes_orig': src.stat().st_size, 'bytes_nob': nob.stat().st_size}
        print(name, report[name], flush=True)
    (OUT / 'clips.json').write_text(json.dumps({'active': ACTIVE, 'others': OTHERS}, ensure_ascii=False), encoding='utf-8')
    (OUT / 'encode-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding='utf-8')
    return 0


if __name__ == '__main__':
    sys.exit(main())
