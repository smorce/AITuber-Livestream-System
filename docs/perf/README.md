# 性能計測（bench/ と docs/perf/）

7領域（avatar-core, avatar-player, tv, runtime, server, tools-analysis, tools-image）のベンチを
`bench/run.py` でまとめて実行する。比較先は短縮構成なら `docs/perf/baseline-quick.json`、通常構成なら
`docs/perf/baseline.json` が既定で、`--baseline` の明示指定を優先する。

## 実行手順

作業コピーのルートで実行する。Python 側のベンチ（tools-analysis・tools-image）は numpy・Pillow・OpenCV を使うので、
`uv run` 経由で動かす（`python3 bench/run.py` は `*_bench.py` を自分と同じ Python で起動する）。node と ffmpeg も要る。

```bash
UV='uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless'

# 短縮構成で1回だけ（約20秒）
$UV python bench/run.py --quick --repeat 1

# baseline と比べる（悪化があれば一覧を出して終了コード1）。npm run bench:check と同じ
$UV python bench/run.py --quick --check

# 本計測（各ベンチ3回の中央値）を履歴に残す。--repeat 5 で約数分
$UV python bench/run.py --repeat 5 --record
```

| オプション | 意味 |
|---|---|
| `--quick` | 各ベンチに `BENCH_QUICK=1` を渡す。省略時は親環境の値も各ベンチから取り除く |
| `--repeat N` | 各ベンチを正整数 N 回（既定3）実行し、項目ごとに中央値をとる |
| `--out PATH` | 集約 JSON を書く。形式は `{"commit","date","quick","repeat","areas":{領域:{項目:値}}}` |
| `--record` | `docs/perf/history/<日付>-<短いsha>.json` に保存する |
| `--check [--baseline PATH]` | ベンチ開始前に比較元を読み込む。`--out` が同じファイルを指す場合も、読み込み済みの値と比べて今回の値を書き出す |

ベンチ開始前に Git の短いコミット SHA を取得する。取得に失敗した場合や実行回数が不正な場合はエラーで終了する。
各ベンチの終了コードが非ゼロ、標準出力を復号できない、標準出力が空、または最終行が不正な場合は、
ベンチ名を示して終了する。復号エラーでは `<benchmark name>: could not decode benchmark output` を標準エラー出力に表示し、
集約 JSON の出力・保存前に終了する。

### 悪化の判定（`--check`）

- 悪化量が baseline の **25% 超** かつ **下限超** のときに悪化とする。十進値で比較し、どちらか一方でも境界値と等しければ悪化にしない。
- 基本の下限は `_ms` が 5 ms、`_mb` が 5 MB（計測値の単位）、`_bytes` が 64 KiB。既知の例外は次の表に従い、その他の下限は 0。
- 末尾 `_rate`・`_fps`、server の `video_diag_append_ops_s`、avatar-player の `pose_calls_before_first_render` は値が小さくなると悪化する。それ以外は値が大きくなると悪化する。
- baseline にない領域・項目、今回の計測にない項目は警告だけ出す（終了コードに影響しない）。
  baseline と `quick` が違うときも警告する。
- `--check` と `--out` または `--record` を併用すると、保存する初回集約値を判定に使う。
  悪化した場合も集約 JSON を保存し、悪化を報告して終了コード1を返す。
- 保存指定のない短縮版同士の比較で `avatar-core.videoPlan_60s_20cues` が両方の境界を超えた場合は、
  `avatar_core.bench.cjs` を独立したプロセスで5回追加実行する。追加試行の中央値も同じ境界を超えた場合に悪化と判定する。
  追加試行の中央値は標準エラー出力に表示し、標準出力の集約 JSON には `--repeat` で指定した初回計測の中央値を載せる。

| 領域 | 例外項目 | 下限 |
|---|---|---|
| avatar-core | 口形計算・動画予定・経路・全クリップの既知の時間項目 | 5 ms |
| avatar-core | `vowelOf_48k_40ms`、`smoothShapes_60s`、既知の関数の `_per_call` | 5000 µs |
| avatar-core | `steadyFrames_heap_all_clips` | 5 MB |
| avatar-player、tv | 既知のフレーム・tick・間隔の `_us` 項目 | 5000 µs |
| runtime | WAV 探索・読み込み、テキスト処理、モックの既知の時間項目 | 5 ms |
| runtime | `speech_mock_peak_alloc`、`video_mock_peak_alloc` | 64 KiB |
| server | `video_diag_append_ops_s` | 10,000 ops/s |
| tools-analysis | 既知のツール実行時間、JSON パース時間 | 5 ms |
| tools-analysis | 既知のツールのピーク RSS、`videos_json_node_heap` | 64 KiB |

集約 JSON は項目ごとの数値を保持するため、比較時は末尾規則と領域別の例外表から単位と方向を決める。
たとえば 5 ms の下限は 1 フレームあたり数 µs の小さな変化を拾わない。実行時間や RSS が悪化した場合は、
負荷や処理系の差を考慮して、同じ構成・環境で試行を増やして確認する。
決定的な転送・プロセス起動回数や既知の例外に該当しない項目は、従来の末尾規則で判定する。

## ベンチ規約

- ファイル名：node は `bench/<名前>.bench.cjs`、Python は `bench/<名前>_bench.py`。`bench/run.py` はこの2つの形だけを拾う。
- 作業コピーのルートを cwd として引数なしで動くこと。`BENCH_QUICK=1` で短縮構成（目安 20 秒以内）。
- 標準出力の **最後の1行** を `{"area":"<領域>","metrics":{"<項目>":{"value":数値,"unit":"...","better":"lower|higher"}}}` にする
  （値をそのまま数値で書いてもよい）。途中の行は自由。数値でない値は集約で無視する。
- 入力は固定 seed の合成データかリポジトリ内の素材だけにし、ネットワーク・GPU・外部サービスを使わない。
  素材（mp4/png/wav）は書き換えず、一時ファイルは一時フォルダーに置く。
- 項目名の末尾に単位を付ける（`_ms`・`_mb`・`_bytes`・`_rate`・`_fps`）と `--check` の下限と向きが正しく効く。
- 7領域の名前とファイルの対応は `tests/test_perf_regression.py` が文字列で検査する。領域を足したらそこも直す。

## baseline の更新ルール

- baseline を更新するのは、**意図した変更**（最適化の取り込み、仕様変更で処理量が変わった、
  ベンチの項目を足した・変えた）のときだけ。悪化を消すために更新しない。
- 通常版は通常構成・5回で更新し、同時に履歴へ残す。
  `uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless python bench/run.py --repeat 5 --out docs/perf/baseline.json --record`
- 短縮版は短縮構成・5回で更新し、独立した `npm run bench:check` で確認する。
  `uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless python bench/run.py --quick --repeat 5 --out docs/perf/baseline-quick.json`
- 計測中はほかの重い処理を動かさない（テストの並行実行も避ける）。
- コミット本文に **更新の理由** と、変わった主な項目（前→後）を書く。

## 2026-12-15 の計測基盤修正

Ubuntu 24.04.3 LTS（Linux x86_64）、Intel Core i7-14700KF、Python 3.12.3、Node.js 22.21.0、
npm 10.9.4、uv 0.7.13、FFmpeg 6.1.1 で計測した。Python の追加パッケージは
NumPy 2.5.5、Pillow 13.0.0、OpenCV 5.1.0。作業コピーの HEAD は `f90f33e` で、修正後の計測は
アプリによるコミット前の作業ツリーで行った。集約 JSON の `commit` は計測時の HEAD を示す。
計測に使った `bench/run.py` の Git blob ハッシュは `e4ea408ccb1058d6a331e00c1c45572a8ca6eb59`。

```bash
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"
unset UV_PROJECT_ENVIRONMENT BENCH_QUICK
UV='uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless'

# 修正前の比較
$UV npm run bench:check

# 修正後の短縮 baseline の生成、回帰テスト、独立した再計測
$UV python bench/run.py --quick --repeat 5 --out docs/perf/baseline-quick.json
$UV python -m pytest -q tests/test_perf_framework.py tests/test_perf_regression.py
$UV npm run bench:check
```

### 改善前と改善後の判定結果

| 実行 | 比較元 | 計測領域 | 悪化 | 比較警告 | 終了コード |
|---|---|---:|---:|---:|---:|
| 修正前の `npm run bench:check` | 通常版（5試行） | 7 | 26 | 114 | 1 |
| 修正後の `npm run bench:check` | 短縮版（5試行） | 7 | 0 | 0 | 0 |

同じベンチ実装で取得した各領域の代表値を示す。値は列ごとの試行の中央値。

| 領域・項目 | 単位 | 修正前の短縮3試行 | 修正後の短縮5試行（baseline） | 修正後の独立した短縮3試行 |
|---|---|---:|---:|---:|
| avatar-core `mouthTrack_48k_10s_stereo` | ms | 4.493 | 3.831 | 3.797 |
| avatar-player `pose_calls_before_first_render` | 回 | 1 | 1 | 1 |
| tv `tv_fixed_dom_writes_per_tick` | 回/tick | 0.025 | 0.025 | 0.025 |
| runtime `span_32b_48k_2ch_10s_silent` | ms | 1.634 | 1.574 | 1.641 |
| server `video_diag_append_ops_s` | ops/s | 156,921.3 | 161,155.2 | 157,094.0 |
| tools-analysis `mouth_track_peak_rss` | bytes | 90,824,704 | 90,836,992 | 90,644,480 |
| tools-image `seam_fix_ms` | ms | 220.131 | 229.494 | 223.735 |

修正前の26件は avatar-core 10件、tv 11件、runtime 5件だった。警告114件のうち1件は構成の違い、
113件は短縮計測にない項目だった。採用した施策ごとの効果を次に示す。

- 短縮版を既定にしたことで、同じ負荷設定の値を比較できる。例えば tv の
  `tv_fixed_dom_writes_per_tick` は通常版の 0.006 に対して短縮構成では 0.025 だった。
  96 tick あたりの動画転送60回は短縮版の判定でも下限0のまま確認する。
- 実ベンチの単位に基づく例外により、修正前に取得した値を同じ通常版に照合し直すと、悪化件数は26件から8件に減った。
  残った8件は構成の異なる比較で発生した。短縮版の予備再測定でも、旧規則が拾った小幅な時間の変動5件
  （avatar-core 1件、runtime 4件）は新規則で0件になった。
- server の診断ログ追記速度は、予備の短縮5試行の中央値 159,008.1 ops/s に対し独立3試行で
  153,379.2 ops/s に下がった。単独で短縮5試行を測ると 152,028.4〜161,286.0 ops/s、
  独立した3試行では 154,764.3〜161,971.5 ops/sだった。全幅 9,943.1 ops/s を切り上げ、
  この項目の下限を 10,000 ops/s とした。値が下がる方向を悪化とし、25%超も同時に要求する。
- 十進の境界判定により `hit_rate` の 0.8 → 0.6 を25%ちょうどと扱う。偽ベンチでは、
  明確な悪化で比較元と出力先が同じときも終了コード1となり、出力に今回の値が保存されることを確認した。
  Git SHA、実行回数、子プロセスの出力が不正な場合の失敗も偽ベンチで検査した。

短縮版の判定対象は短縮構成で出力した項目に限られる。通常構成だけの長尺入力は通常版との比較で確認する。
合成ベンチやスタブは実際の描画・音声処理・ストリーミングの負荷を再現できないため、Windows 実機の挙動、
OBS での配信・録画、Speech.cpp による実際の音声合成の動作・性能は未検証。

### 短縮チェックの再測定

差し戻し時の短縮チェックでは `videoPlan_60s_20cues` が 12.610 → 36.408 ms となり、終了コードは1だった。
同じアバター実装で過去に測った3プロセスの値も 12.112、12.740、44.750 ms と振れていた。
短縮構成でこの項目は1プロセスあたり3回の計測の中央値を使うため、初回の判定が悪化を示したときは独立した追加試行で確認する。
偽ベンチでは、追加試行の中央値が 12.800 ms なら通過し、20.000 ms なら悪化として終了コード1になることを確認した。
同時に検出された決定的な回数の悪化も終了コード1となる。両方の計測で値が振れた場合は悪化が報告され得るため、
その場合は標準エラー出力の追加試行中央値と、同一環境での通常構成の測定値を確認する。

main の `089672b` を取り込んだ作業コピーで、上記と同じ環境・手順により短縮版を5試行で再生成した。
今回の `opencv-python-headless` パッケージの版は 5.1.0.95。
計測時の HEAD は `926eea2`、`bench/run.py` の Git blob ハッシュは `ef1e33c4aa650b70aa194028c93eec953cca96ad`。
マージと修正のコミット前に採取したため、集約 JSON の `commit` はその時点の HEAD を示す。

| 実行 | 短縮 baseline（ms） | `videoPlan_60s_20cues` の初回中央値（ms） | 悪化件数 | 終了コード |
|---|---:|---:|---:|---:|
| 差し戻し時の `npm run bench:check` | 12.610 | 36.408 | 1 | 1 |
| 修正後の `npm run bench:check`（1回目） | 12.464 | 12.540 | 0 | 0 |
| 修正後の `npm run bench:check`（2回目） | 12.464 | 12.703 | 0 | 0 |

修正後の指定検証では pytest の対象62件が通過した。`npm run bench:check` はどちらも7領域の243項目を比較し、比較警告は0件だった。

### 保存時の悪化判定と標準出力の復号エラー

Ubuntu 24.04.3 LTS（WSL2、Linux x86_64）、Intel Core i7-14700KF、Python 3.12.3、Node.js 22.21.0、
npm 10.9.4、uv 0.7.13、FFmpeg 6.1.1、NumPy 2.5.5、Pillow 13.0.0、OpenCV 5.1.0 で検証した。
HEAD は `127133acdbf0` で、アプリによるコミット前の作業ツリーを用いた。

```bash
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"
set -euo pipefail
unset UV_PROJECT_ENVIRONMENT BENCH_QUICK
export UV_OFFLINE=1
~/.local/bin/uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless python -m pytest -q tests/test_perf_framework.py tests/test_perf_regression.py
~/.local/bin/uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless npm run bench:check
```

悪化判定の再現には、短縮 baseline の 12.610 ms に対し、初回は 36.408 ms、追加試行では 12.800 ms を返す偽ベンチを使った。
復号エラーの再現には、正しい JSON の次の行に不正な UTF-8 を出す偽ベンチを使った。

| 検証 | 改善前 | 改善後 |
|---|---|---|
| `--baseline` と `--out` に同じパスを指定 | 36.408 ms を保存。追加5試行で悪化なし、終了コード0 | 36.408 ms を保存。初回値で悪化1件、終了コード1 |
| 正しい JSON に続く不正 UTF-8 | トレースバック、終了コード1、出力ファイルなし | ベンチ名付き英語エラー、トレースバックなし、終了コード1、出力ファイルなし |
| 対象 pytest | 62件通過、新規2件が再現した不具合で失敗 | 64件通過、終了コード0 |

保存時の判定を初回集約値に合わせたことで、短縮確認の追加試行によって保存値の悪化が取り消されることを防げる。
一時作業領域での `--record` でも、追加試行をせずに履歴へ 36.408 ms を保存し、悪化1件と終了コード1を返すことを確認した。
保存指定のない短縮チェックでは、既存の追加5試行、終了コード、報告対象、標準出力の初回集約値を回帰テストで確認した。
復号エラーを捕捉したことで、厳格な復号を維持しながら、終了時にどのベンチの出力が壊れたかを特定できる。

修正後の独立した `npm run bench:check` は、既存の短縮 baseline（`455d6a7`）に対して7領域243項目を比較し、
悪化0件、警告0件、終了コード0だった。`videoPlan_60s_20cues` は baseline の 12.762 ms に対し、
初回の3試行の中央値が 13.304 ms で、追加試行は発生しなかった。これは判定とエラー処理の修正であり、
ベンチ対象の実行速度は改善指標にしていない。baseline の更新と統合後の比較は担当 E で行う。

保存時の判定には初回集約値のばらつきが残る。時間指標に悪化が出た場合は、同一環境で独立した計測を行って再現性を確認する。
通常版の実測比較は短縮構成の退行確認を行う本作業の範囲外とした。合成データとモックを使った Linux 上の検証のため、
Windows 実機での起動、OBS の配信・録画、Speech.cpp の実音声合成の動作・性能は未検証。

## 次回の定期最適化の進め方

1. `bench/run.py --repeat 5 --record` で現状を履歴に残し、baseline と `--check` で比べる。
2. 前回の総括（`docs/perf/2026-12-15-summary.md`）の「残存改善余地」と、`TASKS.md` の未着手・保留から対象を選ぶ。
3. 領域ごとに作業を分け、各作業は「改善前を3回以上計測 → 等価性テスト（ゴールデン）を先に書く → 改修 → 改善後を計測」
   の順で進め、`docs/perf/<日付>-<領域>.md` に「改善前」「改善後」の表を残す。
4. 全作業を取り込んだ後、`node --test tests/*.test.cjs` と `pytest -q` を通し、mp4/png/wav に差分がないことを確かめてから
   baseline を更新する（上のルールに従う）。
5. Windows 実機・OBS・Speech.cpp でしか確かめられない項目は、総括の確認リストに積んで総監督に渡す。

## 第5便C ベンチ一過性悪化の切り分け

第4便の短縮チェックで一度だけ出た `avatar-core.videoPlan_60s_20cues`（12.8→44〜45 ms）と
`runtime.video_mock`（0.825→67.497 ms）の悪化について、旧版（`127133a`）と現行（`4b9ebf7`）を同じ環境で交互に測って原因を切り分けた。

### 環境と計測コマンド

- WSL2（Linux 6.18、28 論理 CPU、メモリ 47 GB）、Node v22.21.0、Python 3.12.3。`/tmp` は ext4（`data=ordered`）。
  同じマシンで他の作業コピーのベンチや常駐プロセスも動いており、計測は無負荷の専用機ではない。
- 旧版は `git worktree add /tmp/s5r-C-old 127133a`、改善前の現行は `git worktree add /tmp/s5r-C-before 4b9ebf7` で用意した（作業後に `git worktree remove`）。
- 交互実行: 各周回で「短縮→通常」それぞれに「旧版→現行」の順で `node bench/avatar_core.bench.cjs` と `python bench/runtime_bench.py` を独立プロセスで実行し（8周）、
  最終行 JSON の `videoPlan_60s_20cues` と `video_mock` を集計した。avatar_core は試行ごとの生の時間も記録した。
- 寄与の切り分け:
  (a) 初回と2回目以降: 上の生の試行時間を試行番号ごとに集計。`video_mock` は 1 プロセス内で `video_calls` を6回繰り返す測定を120プロセス、
  `generate` 1回ごとの時間と遅い回の cProfile を 40 プロセス以上で記録。
  (b) 並行負荷: CPU 数ぶんの `while True: pass` を並走させて各3回。さらに `dd` による 512 MB 書き込みの繰り返しを並走させて6回。
  (c) 一時ファイルの置き場: `TMPDIR` を `/tmp` と OneDrive 配下（`/mnt/c/...`）の作業コピーにして各4回。
- 順序: `server_bench.py` / `tv.bench.cjs` / `tools_image_bench.py` / `tools_analysis_bench.py` の直後に `runtime_bench.py` を3回ずつ。
  時系列: `BENCH_QUICK=1 python bench/runtime_bench.py` を156秒間に150回連続実行。
- 判定: 改善前（`/tmp/s5r-C-before`）と改善後（本作業コピー）で `uv run ... python bench/run.py --quick --check` を交互に6回ずつ。

### 切り分け結果

旧版/現行の交互実行（値は各プロセスの最終行 JSON）。

| 回 | 構成 | 旧版 videoPlan (ms) | 現行 videoPlan (ms) | 旧版 video_mock (ms) | 現行 video_mock (ms) |
|---|---|---|---|---|---|
| 1 | 短縮 | 33.97 | 25.17 | 0.826 | 0.832 |
| 1 | 通常 | 13.36 | 13.30 | 0.827 | 0.789 |
| 2 | 短縮 | 12.30 | 20.63 | 0.832 | 0.846 |
| 2 | 通常 | 11.43 | 12.99 | 0.751 | 1.208 |
| 3 | 短縮 | 42.77 | 44.02 | 1.799 | 0.882 |
| 3 | 通常 | 12.83 | 11.81 | 0.848 | 1.191 |
| 4 | 短縮 | 19.74 | 11.46 | 21.193 | 0.862 |
| 4 | 通常 | 12.41 | 12.60 | 1.143 | 0.795 |
| 5 | 短縮 | 13.17 | 12.49 | 0.800 | 0.831 |
| 5 | 通常 | 13.02 | 12.16 | 0.777 | 0.792 |
| 6 | 短縮 | 12.19 | 44.38 | 0.844 | 0.814 |
| 6 | 通常 | 11.80 | 11.90 | 0.898 | 0.869 |
| 7 | 短縮 | 12.19 | 12.43 | 0.775 | 0.910 |
| 7 | 通常 | 12.32 | 13.52 | 0.794 | 0.802 |
| 8 | 短縮 | 13.54 | 12.41 | 0.759 | 0.796 |
| 8 | 通常 | 12.55 | 12.13 | 0.796 | 0.792 |

- 旧版と現行で分布は同じ（短縮 videoPlan の中央値は旧版 13.35 / 現行 16.56 ms でどちらも 12 ms 台と 42〜44 ms 台の二峰、通常は旧版 12.48 / 現行 12.38 ms）。
  コードの退行ではない。
- (a) 初回試行: videoPlan_60s_20cues の試行番号ごとの中央値は、短縮（3試行）で 44.3 / 12.9 / 12.3 ms、通常（7試行）で 43.6 / 12.3 / 12.7 / … ms。
  1試行目は 16/16 プロセスで 30 ms 超、2試行目も短縮で 4/16 プロセスが 30 ms 超、3試行目以降は 0。
  短縮構成は3試行の中央値＝2試行目なので、2試行目が冷えたままのプロセスで 44 ms になる。通常構成は7試行なので中央値に冷えが出ない。
  **原因は計測手順（プロセス内の冷えた初回試行を結果に含めること）と数値で確認できた。**
  一方 `video_mock` は、120プロセス×6回の測定で 5 ms 超は1回（87.8 ms）だけ。`generate` 1回ごとの記録では 1回目は 2〜3 ms で、
  遅い回は 3回目以降（例: 8回中3回目が 826 ms、5回目 10.9 ms、8回目 8.4 ms）に出る。初回の冷えではない。
- (b) 並行負荷: CPU ループ並走では videoPlan が 短縮 47〜129 ms / 通常 24〜38 ms と全面的に遅くなる（停止の一過性とは形が違う）。
  `video_mock` は CPU 負荷下でも 1.2〜2.1 ms、`dd` の書き込み並走下でも 0.81〜1.14 ms で、67 ms 級は再現しなかった。
- (c) 一時ファイルの置き場: `/tmp` は中央値 0.81〜2.08 ms（4回中1回ずつ 24〜44 ms の停止あり）、OneDrive 配下は旧版・現行とも
  常に 185〜243 ms。OneDrive 配下は一様に遅いだけで、一過性の 67 ms とは一致しない。
- `video_mock` の遅い回を cProfile で見ると、時間のほぼ全部が `posix.replace`（`VideoRuntime.generate` の
  `temporary.replace(target)` / 既存の `latest.mp4` への置き換え）に入っていた（0.67〜0.83 秒）。ext4 の rename が
  ジャーナル／書き戻しの完了待ちで止まる現象で、ベンチのコードではなくディスク全体の状態に依存する。
- 順序・時系列: 最初の順序測定では `server_bench.py` 直後の 9回中6回が 31〜112 ms（他の3ベンチの直後 27回と前段なし 9回はすべて 1.3 ms 未満）だった。
  しかし再測定では `server_bench.py` 直後が 9回中3回（同じ1周に集中）、その直後に前段なしで測った 9回中7回が 25〜84 ms になった。150回の連続実行では悪化 11回がすべて最初の 17 秒に連続し、残りの 139 秒は 0 回。
  つまり悪化は「どのベンチの後か」ではなく、外部要因でディスクが詰まった時間帯に固まって起きる。この時間帯は再現手順で作れなかった。

### 改善前

- `bench/run.py --quick --check`（`4b9ebf7`）6回: videoPlan の初回集約値が 41.9 / 45.8 / 44.2 ms になった回が 6回中3回あり、
  そのたびに追加5試行の再計測（約7秒）が走った（再計測後は 12.6〜13.5 ms で悪化扱いにはならない）。
  所要時間は 54.4〜67.5 秒（中央値 60.2 秒）。`video_mock` は6回中2回で 33.4 / 79.3 ms の悪化が出て終了コード1。
- 単体の `BENCH_QUICK=1 node bench/avatar_core.bench.cjs`（交互実行の後半8周）: 旧版は 8回中4回が 42.6〜45.2 ms。

### 改善後

採用した施策は「videoPlan のベンチ内ウォームアップ2回（結果に含めない）」のみ（`bench/avatar_core.bench.cjs` の `timeMs` に
`warmup` 引数を追加し、`videoPlan_60s_*` にだけ使う）。`bench/run.py` の判定・RATIO・下限・終了コードは変えていない。

- 同一手順の交互実行（8周）: 現行の短縮 videoPlan は 12.13〜12.95 ms（8/8 で 13 ms 未満）、通常は 11.59〜12.19 ms。
  同じ周回の旧版短縮は 8回中4回が 42.6〜45.2 ms のまま。
- `bench/run.py --quick --check` 6回: videoPlan の初回集約値は 11.7〜12.7 ms で、追加5試行の再計測は 0回。
  所要時間は 53.6〜58.9 秒（中央値 54.35 秒、改善前比 約6秒短縮）。ウォームアップの追加コストは 1 プロセスあたり約 90 ms。
- `video_mock` の悪化は改善後も6回中2回（62.4 / 37.7 ms）で残った（下の「残存課題」）。

### 施策ごとの効果

| 施策 | 対象 | 効果 |
|---|---|---|
| ベンチ内ウォームアップ2回（結果に含めない） | avatar-core.videoPlan_60s_* | 短縮の二峰（12 / 44 ms）が解消し 8/8 で 13 ms 未満。run.py の再計測発生 3/6 → 0/6、チェック所要時間中央値 60.2 → 54.35 秒 |
| run.py の再計測を video_mock に広げる | runtime.video_mock | 不採用。悪化は外部要因の時間帯（観測では約17秒続く）に固まって出るため、直後の5回再計測も同じ時間帯に入る。150回系列を5回ずつに区切った中央値でも 30区間中2区間が悪化のままで、吸収は保証できない |

### 退行チェック

- 判定条件（RATIO=0.25、`floor_of` の項目別下限、悪化時の終了コード1、中央値集約、`confirm_video_plan_regression` の既存方式）は変更していない。
- `tests/test_perf_framework.py::test_check_video_plan_warmup_absorbs_cold_trials_only` で、videoPlan を差し替えた偽の実装を
  実際のベンチに読ませ、子プロセス出力を `bench/run.py --quick --check` に通して確かめる:
  悪化なし→終了コード0、プロセス内の最初の2試行だけ 62 ms→終了コード0（ウォームアップで吸収）、
  全試行 62 ms（baseline 2 ms に対し25%超かつ下限5 ms超）→再計測後も悪化として終了コード1。
- ウォームアップは各プロセス内の最初の2回だけを捨てる。測る試行数（短縮3 / 通常 reps）と中央値はそのままで、
  継続的な遅さは全試行に出るので検出能力は落ちない。既存テストの期待値は変えていない。

### 残存課題と未実施理由

- `runtime.video_mock` の一過性悪化は環境の一過性（ext4 の rename がディスク全体の書き戻し待ちで止まる時間帯）と判断し、実装しなかった。
  初回試行（1回目は常に速い）・試行順（直前のベンチに依らない）・CPU 負荷／自前の書き込み負荷（再現しない）のいずれでも説明できない。
  1回の停止（0.5〜0.8 秒）が8回平均に入ると 60〜100 ms になるため影響が大きい。指標を中央値に変える・除外する・閾値を緩めるのは
  悪化を見逃す方向なので行わない。この項目が悪化と出たときは、時間をおいて単体で `BENCH_QUICK=1 python bench/runtime_bench.py` を
  数回測り直して再現性を確かめる。
- 同じマシンで他のベンチが走ると CPU 負荷で videoPlan も全体に遅くなる（(b)）。ウォームアップでは吸収できない（吸収すべきでもない）ので、
  baseline 作成と `--check` は他の重い処理と並行させない。

### Windows 実機で未検証の事項

- 計測はすべて WSL2 上の Linux で行った。Windows 実機の Node / Python で JIT の冷え方（初回2試行）が同じかは未確認。
- `video_mock` の停止は ext4 の rename に固有の可能性が高く、NTFS 上での `Path.replace` の挙動と頻度は未検証。
- OneDrive 同期フォルダ上の作業コピーで一時ファイルが一様に遅い（約 200 ms）点は WSL2 の `/mnt/c` 経由の値で、Windows ネイティブでは未計測。
