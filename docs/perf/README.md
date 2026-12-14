# 性能計測（bench/ と docs/perf/）

7領域（avatar-core, avatar-player, tv, runtime, server, tools-analysis, tools-image）のベンチを
`bench/run.py` でまとめて実行し、`docs/perf/baseline.json` と比べて悪化を見つける。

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
| `--quick` | 各ベンチに `BENCH_QUICK=1` を渡す（短縮構成） |
| `--repeat N` | 各ベンチを N 回（既定3）実行し、項目ごとに中央値をとる |
| `--out PATH` | 集約 JSON を書く。形式は `{"commit","date","quick","repeat","areas":{領域:{項目:値}}}` |
| `--record` | `docs/perf/history/<日付>-<短いsha>.json` に保存する |
| `--check [--baseline PATH]` | baseline（既定 `docs/perf/baseline.json`）と比べる |

### 悪化の判定（`--check`）

- 悪化量が baseline の **25% 超** かつ **下限超** のときに悪化とする。ちょうどは悪化にしない。
- 下限は項目名の末尾で決める：`_ms` 5ms、`_mb` 5MB、`_bytes` 64KiB、その他 0。
- 末尾 `_rate`・`_fps` は大きいほど良いとみなし、向きを逆にする。それ以外は小さいほど良い。
- baseline にない領域・項目、今回の計測にない項目は警告だけ出す（終了コードに影響しない）。
  baseline と `quick` が違うときも警告する。

注意：

- 判定は項目名だけで行い、各ベンチの `unit`・`better` は見ない。たとえば avatar-core の
  `mouthTrack_48k_60s_mono`（単位 ms）や tv の `*_us` は「その他（下限0）」になる。
  server の `video_diag_append_ops_s` は大きいほど良いが、末尾が `_rate`/`_fps` でないので小さいほど良い扱いになる。
- 時間の項目は環境の負荷でぶれる。2026-12-15 の版では、コードを変えずに通常構成で `--check` しても runtime の 1ms 前後の項目が25件悪化と出た。
  下限0の項目が悪化と出たら、該当ベンチを単独で `--repeat 5` 相当に測り直してから判断する。
- baseline は通常構成（`quick=false`）で作っている。`bench:check` は `--quick` なので構成が違い、
  短縮構成で値が大きくなる項目（1回あたりの時間など）は悪化と出ることがある。厳密に比べるときは `--quick` を外す。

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

- `docs/perf/baseline.json` を更新するのは、**意図した変更**（最適化の取り込み、仕様変更で処理量が変わった、
  ベンチの項目を足した・変えた）のときだけ。悪化を消すために更新しない。
- 更新は通常構成・5回で行い、同時に履歴へも残す：
  `uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless python bench/run.py --repeat 5 --out docs/perf/baseline.json --record`
- 計測中はほかの重い処理を動かさない（テストの並行実行も避ける）。
- コミット本文に **更新の理由** と、変わった主な項目（前→後）を書く。

## 次回の定期最適化の進め方

1. `bench/run.py --repeat 5 --record` で現状を履歴に残し、baseline と `--check` で比べる。
2. 前回の総括（`docs/perf/2026-12-15-summary.md`）の「残存改善余地」と、`TASKS.md` の未着手・保留から対象を選ぶ。
3. 領域ごとに作業を分け、各作業は「改善前を3回以上計測 → 等価性テスト（ゴールデン）を先に書く → 改修 → 改善後を計測」
   の順で進め、`docs/perf/<日付>-<領域>.md` に「改善前」「改善後」の表を残す。
4. 全作業を取り込んだ後、`node --test tests/*.test.cjs` と `pytest -q` を通し、mp4/png/wav に差分がないことを確かめてから
   baseline を更新する（上のルールに従う）。
5. Windows 実機・OBS・Speech.cpp でしか確かめられない項目は、総括の確認リストに積んで総監督に渡す。
