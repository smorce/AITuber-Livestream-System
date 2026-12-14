"""実素材 PNG を使い、画像生成道具ごとの処理時間と最大 RSS を測る。"""
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
ASSETS = ROOT / 'avatar/rose'
TOOLS = ('build_avatar', 'build_avatar_frame', 'build_inbetweens',
         'bend_pose', 'prepare_mouths', 'seam_fix')
THREAD_ENV = dict(OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='1', MKL_NUM_THREADS='1')


def prepare_case(name, folder, quick):
    """一時入力の準備と計測される処理を分ける。"""
    from importlib import import_module

    import numpy as np
    from PIL import Image

    tool = import_module(f'tools.{name}')

    def load(file, mode='RGB'):
        with Image.open(ASSETS / file) as source:
            return source.convert(mode)

    def composite(base, file, position=(0, 0)):
        image = base.convert('RGBA')
        image.alpha_composite(load(file, 'RGBA'), dest=position)
        return image.convert('RGB')

    def array(image):
        return np.asarray(image, dtype=np.float64)

    bg = load('background.png')
    raw, out = folder / 'raw', folder / 'out'
    raw.mkdir()
    out.mkdir()

    if name == 'build_avatar':
        # 緑背景の元絵を、壁と人物が両方残るよう実素材から組み立てる。
        neutral = Image.new('RGB', (1536, 1024), (20, 230, 20))
        neutral.paste(bg.resize((768, 768), Image.LANCZOS), (384, 256))
        neutral.save(raw / 'neutral.png')
        bg.save(raw / 'bg.png')
        edge = 96 if quick else 160
        bg.resize((edge, edge), Image.LANCZOS).save(raw / 'reference.png')
        for state in ('half', 'open'):
            mouth = load(f'mouth_{state}.png').resize((104, 60), Image.LANCZOS)
            edited = neutral.copy()
            edited.paste(mouth, (716, 440))
            edited.save(raw / f'mouth_{state}.png')
        return lambda: tool.main(raw, out)

    if name == 'build_avatar_frame':
        size = 336 if quick else 480
        frame = bg.resize((size, size), Image.LANCZOS)
        frame.save(raw / 'frame.png')
        for state in ('half', 'open'):
            composite(frame, f'mouth_{state}.png', (214, 198)).save(raw / f'mouth_{state}.png')
        if not quick:
            composite(frame, 'nod.png').save(raw / 'nod.png')
        return lambda: tool.main(raw, out)

    if name == 'build_inbetweens':
        # 始点と終点の静止区間を含め、RGB・RGBA の両方を読む。
        states = ('wave',) if quick else ('wave', 'hand_chest', 'nod')
        frame = bg.convert('RGBA')
        poses = [composite(bg, f'{pose}.png').convert('RGBA') for pose in states]
        frames = [bg, frame]
        for pose in poses:
            frames.extend(Image.blend(frame, pose, amount) for amount in (0.25, 0.5, 0.75))
        frames.extend((poses[-1], poses[-1]))
        for i, image in enumerate(frames):
            image.save(raw / f'{i:04d}.png')
        return lambda: tool._convert_one(raw, out / 'transition.mp4', 480, tool.FPS, tool.STILL)

    if name == 'bend_pose':
        if quick:
            bg = bg.resize((320, 320), Image.LANCZOS)
        size = bg.width
        frame = array(bg)
        image = frame.copy()
        # 実素材の上に腕の幅、輪郭の穴、離れた細線を再現する。
        image[size // 4:3 * size // 4, 2 * size // 5:3 * size // 5] = (180, 40, 40)
        image[size // 3:size // 2, 9 * size // 20:11 * size // 20] = (
            frame[size // 3:size // 2, 9 * size // 20:11 * size // 20])
        image[10:-10, 20:23] = (60, 60, 60)

        def bend():
            mask = tool.arm_mask(frame, image)
            result = tool.bend(image, mask, (size // 2, 3 * size // 4),
                               (size // 2, size // 4), 8, shift=(3, -3))
            return {'arm_mask': mask, 'bent': result}

        return bend

    if name == 'prepare_mouths':
        shapes = {state: f'mouth_{pose}.png' for state, pose in
                  zip(('closed', 'a', 'i', 'u', 'e', 'o'), ('closed', 'open', 'i', 'u', 'half', 'u'))}
        return lambda: tool.build(ASSETS, out, shapes)

    size = 240 if quick else 480
    frame = array(bg.resize((size, size), Image.LANCZOS)).copy()
    seam, line = size // 2, size // 2
    frame[line-4:line-1] = 30
    stepped = frame.copy()
    stepped[line-4:line-1, seam:] = 230
    stepped[line:line+3, seam:] = 30
    mask = np.zeros((size, size))
    mask[:, seam:] = 1

    def snap():
        return {'stepped': tool.snap_steps(frame, stepped, mask),
                'clean': tool.snap_steps(frame, frame, mask)}

    return snap


def run_case(name, folder, quick):
    import resource
    from contextlib import redirect_stdout

    run = prepare_case(name, folder, quick)
    times = []
    with redirect_stdout(sys.stderr):
        for _ in range(1 if quick else 3):
            start = perf_counter()
            run()
            times.append((perf_counter() - start) * 1000)
    usage = max(resource.getrusage(who).ru_maxrss for who in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN))
    # macOS はバイト、Linux は KiB で返す。
    usage_bytes = usage if sys.platform == 'darwin' else usage * 1024
    return median(times), usage_bytes / 1_000_000


def main():
    if len(sys.argv) > 1:
        _, name, folder, quick = sys.argv
        print(json.dumps(run_case(name, Path(folder), quick == '1')))
        return

    metrics = {}
    quick = os.environ.get('BENCH_QUICK') == '1'
    env = dict(os.environ, **THREAD_ENV)
    with tempfile.TemporaryDirectory(prefix='tools-image-') as tmp:
        for name in TOOLS:
            folder = Path(tmp) / name
            folder.mkdir()
            ms, rss = json.loads(subprocess.check_output(
                [sys.executable, __file__, name, str(folder), str(int(quick))], text=True, env=env))
            metrics[f'{name}_ms'] = dict(value=ms, unit='ms', better='lower')
            metrics[f'{name}_rss_mb'] = dict(value=rss, unit='MB', better='lower')
    print(json.dumps(dict(area='tools-image', metrics=metrics)))


if __name__ == '__main__':
    main()
