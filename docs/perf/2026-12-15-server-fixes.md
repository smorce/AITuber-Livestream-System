# サーバー挙動指摘の修正（server.py・video_diag.py）— 2026-12-15

第1便T3（eab944f）のレビュー指摘のうち、挙動が変わった可能性がある5点を、再現テストを先に書いてから修正した。
比較の基準（改善前の挙動）は第1便より前の 95c8dd5 の server.py / video_diag.py。

## 環境

- WSL2（Linux 6.18.58.1-microsoft-standard-WSL2）、28論理コア、Python 3.12.3（uv 管理の .venv）
- 依存の追加なし（numpy / pillow / opencv-python-headless は確認コマンドの `--with` のみ）

## 計測コマンド

```
BENCH_QUICK=1 ~/.local/bin/uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless python bench/server_bench.py | tail -n 1
~/.local/bin/uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless pytest -q tests/test_server_fixes.py tests/test_server.py tests/test_server_perf.py tests/test_video_diag.py
node --test tests/*.test.cjs
```

## server_bench（改善前 / 改善後）

改善前は修正前の HEAD（fa859d2）、改善後は修正後に2回測った値。BENCH_QUICK=1 の短縮計測なので、±10〜20% は計測のぶれ。

| 指標 | 改善前 | 改善後（1回目） | 改善後（2回目） |
|---|---:|---:|---:|
| import_time_ms | 169.3 | 178.9 | 182.3 |
| startup_rss_mb | 45.85 | 45.92 | 45.90 |
| conditional_get_ms | 1.708 | 1.770 | 2.209 |
| conditional_get_bytes | 0 | 0 | 0 |
| presets_get_ms | 2.094 | 2.307 | 2.652 |
| first_video_diag_ms | 0.882 | 0.865 | 0.987 |
| video_diag_append_ops_s | 161,692 | 159,517 | 158,180 |
| video_diag_loop_stall_ms | 0.701 | 0.835 | 0.430 |
| utterances_1000_delta_bytes | 24,053 | 24,053 | 24,053 |
| utterances_1000_retained | 0 | 0 | 0 |
| worker_loop_stall_ms | 0.805 | 0.673 | 0.785 |

性能上の意味のある変化はない（修正はどれも例外時・競合時の分岐か、起動時1回の `exists()` 追加のみ）。

## 指摘ごとの再現有無・修正有無

| # | 指摘 | 改善前（修正前）の再現テスト | 修正 | 改善後 |
|---|---|---|---|---|
| 1 | /api/clear が await 中に始まった次の発話をキャンセルする | 再現（1件失敗） | あり | 通過 |
| 2 | 古い接続の切断処理が新しい接続の発話を解放する／初回送信失敗で解放されない | 再現（3件失敗） | あり | 通過 |
| 3 | keyframes の無い videos.json で身ぶりが空になる | 再現（2件失敗） | あり | 通過 |
| 4 | video_diag の改行が 95c8dd5 と違う（Windows で CRLF→LF） | 再現（1件失敗、os.linesep を CRLF にして再現） | あり | 通過 |
| 5 | 壊れたリンクの公開・ログフォルダ消失後に書けない | 再現（2件失敗） | あり | 通過 |

tests/test_server_fixes.py は13件（修正前は 9 失敗 / 4 通過。通過の4件は「既存どおりの動作」を固定する回帰テスト）。

## 指摘ごとの効果

1. **clear の取り消し対象**: `clear()` の冒頭で `hub.llm_task` / `hub.synth_task` の参照を取っておき、動画の後始末（`asyncio.to_thread`）を待ったあとでも、その取っておいたタスクだけを cancel する（タスクの参照比較）。95c8dd5 では後始末が同期で await が無かったため、この競合は第1便で生まれたもの。
2. **切断と再接続の重なり**: 切断処理（finally）で、その時点の `hub.current` と世代を先に取っておき、資源（音声・身ぶり・予約・動画）はその発話の分だけ解放する。`hub.current` を空にするのは、待っている間に別の発話へ変わっていない場合だけ。失敗通知も取っておいた世代で出すので、clear 後の世代に古い発話の「failed」が残らない。所有者かどうかは従来どおり `hub.owner is ws`（接続オブジェクトの同一性）で判定。
   さらに、接続直後の `hello`／`speech_snapshot` 送信と `tv_status` 通知を try の中へ移し、初回送信に失敗しても finally の解放（所有権の返却・監視一覧からの除外）が走るようにした。95c8dd5 でも初回送信は try の外だったので、これは指示書の期待仕様に合わせた修正（失敗した接続が再生権を握ったまま残り、次のTVが再生権を取れなかった）。
3. **keyframes 欠落**: `_extract_gestures` で `graph['keyframes']` の KeyError を受けて静止画タグ（manifest の `tags`）へフォールバックする。95c8dd5 の `except (KeyError, OSError, ValueError): pass` と同じ結果。起動時の事前読み込み（`_preload_avatar_metadata`）も同じ関数を通るのでそろう。
4. **改行**: 95c8dd5 はテキストモード（`path.open('a', encoding='utf-8')`）で書いていたため、Windows では CRLF、Linux では LF だった。第1便でバイナリ追記にした際に常に LF になっていたので、行末を `os.linesep` にして元の形に戻した（バイナリ追記・サイズ判定の高速化はそのまま）。テストは同じ環境でのテキストモード書き込みとのバイト列一致と、`os.linesep='\r\n'` での CRLF バイト列一致で固定。
5. **静的公開とログフォルダ**: `_collect_public` で、拡張子が合う項目のうち `os.path.exists()` が False（壊れたシンボリックリンク）のものを除外（直下と avatar 以下の両方）。リンク先が実在するシンボリックリンクは従来どおり公開。
   `video_diag.append` が成否を返すようにし、`record_video_diag` は書き込みに失敗してフォルダが無いときだけ `mkdir(parents=True, exist_ok=True)` して1回だけ書き直す。

## 退行チェック

- `pytest -q tests/test_server_fixes.py tests/test_server.py tests/test_server_perf.py tests/test_video_diag.py` → 54 passed（既存テストの期待値は変更なし）
- `node --test tests/*.test.cjs` → 162 tests, 162 pass, 0 fail
- server_bench の最終行 JSON が `area` と `metrics` を持つことを確認

## 残存課題と未実施理由

- WebSocket の通常終了（`ended`/`failed`/`cancelled` 受信時）も、`ident` を取ってから動画の後始末を await し、そのあと無条件に `hub.current = None` にしている。待つ間に clear と次の発話の配送が重なると同種の競合があり得るが、今回の指摘（切断と再接続）の範囲外で再現テストも書いていないため、手を付けていない。
- ログフォルダ消失時は、1回目の書き込み失敗で `Video diagnostics write failed` の警告が1行出てから作り直して書き直す（記録自体は欠けない）。警告を抑えるには video_diag.append の例外処理を変える必要があり、最小差分を優先した。
- ルート直下の公開対象から壊れたリンクを除くのは 95c8dd5 から見ても挙動の変化（95c8dd5 は直下では存在確認をしていなかった）。指示書の期待仕様に従った。どちらでも配信時は 404 になる。

## Windows実機 / OBS / Speech.cpp で未検証の事項

- Windows での CRLF 書き込みは `os.linesep` を差し替えたテストでのみ確認。実機の .runtime/video-diagnostics.jsonl のバイト列は未確認。
- Windows でのシンボリックリンク（作成に権限が要る）のテストは、作れない環境では skip になる。
- 実ブラウザ（OBS のブラウザソース含む）での切断・再接続の重なり、Speech.cpp による実合成中の clear は、フェイクの接続・タスクでのみ確認。
