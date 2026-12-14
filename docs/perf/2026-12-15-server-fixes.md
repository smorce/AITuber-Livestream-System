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

## 第3便 A — 発話の clear・切断・終了時の競合

### 環境とコマンド

- WSL2（Linux 6.18.58.1-microsoft-standard-WSL2、x86_64）、Intel Core i7-14700KF、28論理コア、CPython 3.12.3、uv 0.7.13。
- 同じ専用作業コピーと uv の実行環境で、改善前の `f90f33e` と修正適用後を各3回計測した。numpy、pillow、opencv-python-headless は `--with` で指定した。

```bash
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"
set -euo pipefail
unset UV_PROJECT_ENVIRONMENT
~/.local/bin/uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless python -m pytest -q tests/test_server_fixes.py tests/test_server.py tests/test_server_perf.py tests/test_video_diag.py
BENCH_QUICK=1 ~/.local/bin/uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless python bench/server_bench.py | tail -n 1 | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["area"]=="server" and d["metrics"]'
```

計測では同じ `BENCH_QUICK=1` コマンドを各3回実行し、`tail -n 1` の出力を保存した。

### 短縮 server_bench の改善前／改善後

| 指標 | 単位 | 前1 | 前2 | 前3 | 後1 | 後2 | 後3 | 中央値の変化 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| import_time_ms | ms | 176.223 | 176.895 | 176.065 | 176.836 | 178.153 | 177.147 | +0.5% |
| startup_rss_mb | MB | 45.93 | 45.898 | 45.824 | 46.09 | 45.973 | 46.027 | +0.3% |
| conditional_get_ms | ms | 1.692 | 1.671 | 1.513 | 1.645 | 2.104 | 1.77 | +5.9% |
| conditional_get_bytes | bytes | 0 | 0 | 0 | 0 | 0 | 0 | 0のまま |
| presets_get_ms | ms | 2.426 | 2.129 | 2.297 | 2.042 | 2.142 | 2.04 | -11.1% |
| first_video_diag_ms | ms | 0.838 | 0.836 | 0.886 | 0.919 | 0.982 | 0.836 | +9.7% |
| video_diag_append_ops_s | ops/s | 163415.6 | 159758.7 | 152418.1 | 159236.9 | 148917.1 | 156961.2 | -1.8% |
| video_diag_loop_stall_ms | ms | 1.027 | 0.522 | 0.427 | 0.947 | 0.757 | 1.069 | +81.4% |
| utterances_1000_delta_bytes | bytes | 24053 | 24053 | 24053 | 24053 | 24053 | 24053 | 0.0% |
| utterances_1000_retained | count | 0 | 0 | 0 | 0 | 0 | 0 | 0のまま |
| worker_loop_stall_ms | ms | 0.775 | 0.533 | 0.739 | 0.873 | 0.707 | 0.741 | +0.3% |

保持発話は全6回で0件。診断処理中の最大イベントループ遅延の中央値は 0.522 ms から 0.947 ms に増えた。各3回の計測範囲は改善前 0.427–1.027 ms、改善後 0.757–1.069 ms で重なっており、変更との因果関係はこの計測では判定できない。短縮ベンチには各競合の解消を個別に計時する項目がない。

### 施策別の効果と退行結果

| 待機点と操作 | 改善前の観測 | 改善後の観測 |
|---|---|---|
| clear の動画削除を止め、同じTVに次の発話を配送して `started` を受信。2回目の clear を挟む場合も検査 | 削除再開後に新発話の後ろへ `clear` が届き、空の snapshot がチャットを消す。2回目が先に進むと世代2の通知が重複する | 世代ごとの `clear`／snapshot が先に届く。削除中に新発話の配送と表示更新が進み、その後も現在ID、再生状態、音声・動画・予約が残る |
| clear の snapshot 送信を止め、次の clear または配送を開始 | 次の clear が世代を進める。配送を始めた場合は snapshot より前に発話が届く | 次の clear と新発話の状態通知・配送が待機し、世代順で届く |
| 古い `utterance` の送信中、TVの初回 `hello` の送信中、チャットの初回 snapshot の送信中に clear | `clear` が送信中の発話を追い越す。初回送信が遅れる場合は古い世代が新しい世代の後に届く | 送信済みの順序で受信でき、世代が逆戻りしない |
| 配送前の `preparing_playback` 通知中に clear または切断 | 捕捉した古い接続に古い発話を送る | 送信直前に所有者・世代・現在IDを再確認し、古い発話の送信を打ち切る |
| 古いTVの切断後、動画の削除中に次のTVの初回 `hello` を失敗させる | 失敗した接続の finally が同じ世代の古い発話を `failed` に更新する | 所有権と現在IDを同時に切り離す。初回送信に失敗した接続は古い発話に触れず、次のTVは削除中に配送を受けられる |
| `ended`／`failed`／`cancelled` の動画削除中に clear と次の配送 | 古い終了処理が削除後に新発話の現在IDを空にする | 現在IDと資源の切り離しは削除待ちの前に済み、新発話の現在ID・状態・資源が残る |
| 同じ3種類の終了通知の送信中に clear と次の配送 | 古い終了処理が再開時点の新発話を取得し、その資源を解放する | 通知前に捕捉した対象を通知後に照合する。新発話の資源と表示が残り、遅れて届いた古い世代の状態はチャットで無視される |

修正前のサーバーでは追加16ケースがすべて失敗し、既存13ケースが通過した。既存ケースでは、clear 自身の削除待ちで開始した LLM・合成タスクの取り消しと、旧TVの削除待ちに clear を挟んで再接続した場合の新発話の解放は再現しなかった。

修正後の指定テストは70件すべて通過し、指定の短縮ベンチマークで最終行JSONの `area == "server"` と `metrics` を検証した。Starlette の TestClient に関する依存の非推奨警告が1件出た。

### 残存課題と未実施理由

- 順序を保証する通知区間では、WebSocket送信が滞ると後続の clear や配送も待つ。テストで送信再開後の順序を確認した。実ネットワークでの待ち時間や、送信先の低速化が他の接続に与える影響は短縮ベンチの計測対象外。
- Windows実機で配信中の動画が開かれている場合の削除・遅延回収は未検証。今回のテストではWSL2で削除処理を同期バリアに置き換えた。
- OBSのブラウザソースでの実再生、再接続時の画面・音声・チャット表示、Speech.cpp の実合成を clear した後に次の合成を開始する挙動は未検証。指定の確認はフェイクWebSocket、テスト音声、短縮ベンチを使い、実機のOBSやSpeech.cppを起動していない。

### 第3便の改善前 `f90f33e` の標準出力最終行（3回、実行順）

```json
{"area": "server", "metrics": {"import_time_ms": {"value": 176.223, "unit": "ms", "better": "lower"}, "startup_rss_mb": {"value": 45.93, "unit": "MB", "better": "lower"}, "conditional_get_ms": {"value": 1.692, "unit": "ms", "better": "lower"}, "conditional_get_bytes": {"value": 0, "unit": "bytes", "better": "lower"}, "presets_get_ms": {"value": 2.426, "unit": "ms", "better": "lower"}, "first_video_diag_ms": {"value": 0.838, "unit": "ms", "better": "lower"}, "video_diag_append_ops_s": {"value": 163415.6, "unit": "ops/s", "better": "higher"}, "video_diag_loop_stall_ms": {"value": 1.027, "unit": "ms", "better": "lower"}, "utterances_1000_delta_bytes": {"value": 24053, "unit": "bytes", "better": "lower"}, "utterances_1000_retained": {"value": 0, "unit": "count", "better": "lower"}, "worker_loop_stall_ms": {"value": 0.775, "unit": "ms", "better": "lower"}}}
{"area": "server", "metrics": {"import_time_ms": {"value": 176.895, "unit": "ms", "better": "lower"}, "startup_rss_mb": {"value": 45.898, "unit": "MB", "better": "lower"}, "conditional_get_ms": {"value": 1.671, "unit": "ms", "better": "lower"}, "conditional_get_bytes": {"value": 0, "unit": "bytes", "better": "lower"}, "presets_get_ms": {"value": 2.129, "unit": "ms", "better": "lower"}, "first_video_diag_ms": {"value": 0.836, "unit": "ms", "better": "lower"}, "video_diag_append_ops_s": {"value": 159758.7, "unit": "ops/s", "better": "higher"}, "video_diag_loop_stall_ms": {"value": 0.522, "unit": "ms", "better": "lower"}, "utterances_1000_delta_bytes": {"value": 24053, "unit": "bytes", "better": "lower"}, "utterances_1000_retained": {"value": 0, "unit": "count", "better": "lower"}, "worker_loop_stall_ms": {"value": 0.533, "unit": "ms", "better": "lower"}}}
{"area": "server", "metrics": {"import_time_ms": {"value": 176.065, "unit": "ms", "better": "lower"}, "startup_rss_mb": {"value": 45.824, "unit": "MB", "better": "lower"}, "conditional_get_ms": {"value": 1.513, "unit": "ms", "better": "lower"}, "conditional_get_bytes": {"value": 0, "unit": "bytes", "better": "lower"}, "presets_get_ms": {"value": 2.297, "unit": "ms", "better": "lower"}, "first_video_diag_ms": {"value": 0.886, "unit": "ms", "better": "lower"}, "video_diag_append_ops_s": {"value": 152418.1, "unit": "ops/s", "better": "higher"}, "video_diag_loop_stall_ms": {"value": 0.427, "unit": "ms", "better": "lower"}, "utterances_1000_delta_bytes": {"value": 24053, "unit": "bytes", "better": "lower"}, "utterances_1000_retained": {"value": 0, "unit": "count", "better": "lower"}, "worker_loop_stall_ms": {"value": 0.739, "unit": "ms", "better": "lower"}}}
```

### 第2便の改善前 `fa859d2` の標準出力最終行

第2便で `tail -n 1 | tee` により保存した行を、当時の作業記録のコマンド出力と照合した。

```json
{"area": "server", "metrics": {"import_time_ms": {"value": 169.264, "unit": "ms", "better": "lower"}, "startup_rss_mb": {"value": 45.848, "unit": "MB", "better": "lower"}, "conditional_get_ms": {"value": 1.708, "unit": "ms", "better": "lower"}, "conditional_get_bytes": {"value": 0, "unit": "bytes", "better": "lower"}, "presets_get_ms": {"value": 2.094, "unit": "ms", "better": "lower"}, "first_video_diag_ms": {"value": 0.882, "unit": "ms", "better": "lower"}, "video_diag_append_ops_s": {"value": 161691.9, "unit": "ops/s", "better": "higher"}, "video_diag_loop_stall_ms": {"value": 0.701, "unit": "ms", "better": "lower"}, "utterances_1000_delta_bytes": {"value": 24053, "unit": "bytes", "better": "lower"}, "utterances_1000_retained": {"value": 0, "unit": "count", "better": "lower"}, "worker_loop_stall_ms": {"value": 0.805, "unit": "ms", "better": "lower"}}}
```

## 第4便 A — TV所有権移譲と clear の順序付け

### 環境とコマンド

WSL2（Linux 6.18.58.1-microsoft-standard-WSL2、x86_64）、Intel Core i7-14700KF（28論理コア）、CPython 3.12.3、uv 0.7.13。専用ブランチ `swarm/75d66b9d/T1` で、改善前のサーバー `127133acdbf0` と修正後のサーバーに同じ回帰テストを適用した。

```bash
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"
set -euo pipefail
unset UV_PROJECT_ENVIRONMENT
~/.local/bin/uv run --link-mode=copy --with numpy --with pillow --with opencv-python-headless python -m pytest -q --tb=short tests/test_server_fixes.py tests/test_server.py tests/test_server_perf.py tests/test_video_diag.py
```

修正後は、アプリ指定の verify も実行した。同じ PATH と uv のコピー方式で、pytest の引数を `-q tests/test_server_fixes.py` として34件通過、終了コード0だった。

### 回帰結果と施策の効果

| 確認項目 | 改善前 | 改善後 |
|---|---|---|
| 世代0で接続済みの2台。旧TVへの世代1の `clear` とチャットへの空 snapshot を送信バリアで順に止め、別TVから `claim` | 旧TVへの `clear` の送信待ち中に所有者が新TVに変わり、所有者の同一性のアサーションで失敗 | 空 snapshot の送信が終わってから移譲を開始。新TVに世代1の `clear`、所有権承認を順に送り、`ready` 受信後に発話を配送。世代1の `ended` で `current`、音声・身ぶり・予約・動画を回収し、チャットを完了に更新 |
| 世代1を受信済みのTV間の往復移譲と所有者自身の再 `claim` | 通過 | 通過。初回の `hello` と成功した `clear` の世代を接続単位で記録する。世代一致時の移譲と再 `claim` は従来の `role` 応答で進む |
| 旧TVへの降格通知で `OSError` | 新TVの承認を受信できず失敗 | 新TVへの世代同期と承認が進み、`ready` 後に配送できる |
| 新TVへの世代同期・所有権承認でそれぞれ `OSError` | 世代同期は送信せず接続処理が待機し、承認時は例外が外に伝播。両ケースが失敗 | 両ケースでロックと所有権が解放され、次のTVが接続して同じ待機発話を受け取れる |
| 既存70件と追加5件の合計 | 71件通過、4件失敗、終了コード1 | 75件通過、終了コード0 |

新TVへの承認が成功した時点で所有者を確定し、新TVから `ready` が届いてから配送する。世代確認と移譲通知は clear・dispatch と同じ `delivery_lock` で直列化する。切断時は接続の世代情報と所有権をロック内で整理し、動画の削除と切断後の状態通知はロック外で実行する。

既存ケースで、プレビューからの移譲拒否、発話中の移譲拒否、clear・切断・通常終了が新発話と重なる場合の資源回収を再確認した。チャットからの移譲拒否は追加テストで確認した。前後とも Starlette の TestClient に関する依存の非推奨警告が1件出た。

### 残存課題と未実施理由

- WebSocket 送信が滞ると、同じロックを使う移譲・clear・配送は送信終了を待つ。送信バリアで順序と送信再開後の進行を確認した。実ネットワークでの待ち時間やスループットは、順序の回帰確認を対象とした今回のテストでは計測していない。
- Windows実機での切断と動画回収、OBSブラウザソースでの世代切り替え後の画面・音声、Speech.cppの実合成と clear の重なりは未検証。WSL2上の自動テストではフェイクWebSocketとテスト用の後処理を使った。
