# アバターの静止画切り替えと口座標の回帰修正

2026-12-15。ベンチマークの改善前は作業開始時の `fa859d2`、改善後は今回の修正を入れた作業コピー。挙動の比較元には `git show 95c8dd5:web/avatar-player.js` と `git show 95c8dd5:web/avatar-core.js` を使った。

## 環境と計測方法

- Ubuntu 24.04.3 LTS、Linux 6.18.58.1-microsoft-standard-WSL2（x86_64）、Intel Core i7-14700KF（28 論理 CPU）、Node.js v22.21.0。
- 改善前と改善後に次のコマンドを各1回実行し、最終行の JSON を採取した。DOM、画像、Canvas、動画、タイマーは Node.js のスタブで模擬した。時間は単回実行の観測値。

  ```sh
  BENCH_QUICK=1 node bench/avatar_player.bench.cjs | tail -n 1
  ```

- 挙動は `node --test tests/avatar-player-fixes.test.cjs` で確認した。`95c8dd5` の比較では、一時ディレクトリに同じテストと `git show` で取得した2ファイルを配置して実行した。

## 改善前と改善後の挙動

| 確認項目 | 比較元 `95c8dd5` | 改善前 `fa859d2` | 改善後 |
| --- | --- | --- | --- |
| 先頭の動画口画像が失敗、後続は無応答 | 停止の再現なし。静止画を描画 | 停止を再現。読み込みが未確定 | 停止の再現なし。静止画を描画 |
| 後続の動画口画像が先に失敗 | 先頭の失敗を報告 | 優先順の差なし | 並列読み込み中も先頭の失敗を報告 |
| `mouthPoseAt(track, NaN)` | `TypeError` | 挙動差を再現。全座標が `NaN` | 挙動差なし。`TypeError` |
| `mouthPoseAt(track, undefined)` | `TypeError` | 挙動差を再現。全座標が `NaN` | 挙動差なし。`TypeError` |

動画用の口画像は並列に読み始め、結果は素材一覧の順に確認する。先頭の失敗が確定した時点で静止画に切り替わる。同じ URL の画像は共有し、失敗時の警告には一覧で最初に失敗した素材を使う。口座標はフレーム添字が `NaN` になる場合に従来と同じ種類の例外を投げる。

## 改善前と改善後の avatar-player ベンチマーク

| 指標 | 改善前 | 改善後 |
| --- | ---: | ---: |
| 最長クリップの冷間口座標計算（ms） | 0.7401 | 0.6991 |
| 最長クリップの初回描画（ms） | 0.0507 | 0.0500 |
| 初回描画前の `mouthPoseAt`（回） | 1 | 1 |
| スタブでの起動（ms） | 9.6858 | 9.4357 |
| 定常動画描画（µs/コマ） | 4.7312 | 4.6502 |
| 発話中の静止画描画（µs/コマ） | 2.6390 | 2.4663 |
| 待機中の静止画描画（µs/コマ） | 0.5474 | 0.4883 |
| `drawImage`（回/1,000 コマ） | 11090.5833 | 11090.5833 |
| `setTransform`（回/1,000 コマ） | 8279.1667 | 8279.1667 |
| 新規 Canvas / video（個/1,000 コマ） | 0 / 0 | 0 / 0 |
| `mouthPoseAt` / `mouthMatrix`（回/1,000 コマ） | 505.1667 / 505.1667 | 505.1667 / 505.1667 |
| `mouthDraws` / `faceSpot`（回/1,000 コマ） | 0 / 852.8333 | 0 / 852.8333 |
| 診断イベント / 停止履歴（5分相当、件） | 20 / 20 | 20 / 20 |
| 診断保存データ（5分相当、bytes） | 2301 | 2301 |
| 診断の1時間相当の実行時間（ms） | 1262.0052 | 889.4323 |
| 診断イベント / 停止履歴（1時間相当、件） | 20 / 20 | 20 / 20 |
| 診断保存データ（1時間相当、bytes） | 2301 | 2301 |
| 診断データの保存（回） | 2400 | 2400 |
| 同時待機のタイマー / コールバックの最大（個） | 1 / 1 | 1 / 1 |
| 静止切り替え後の待機コールバック（個） | 0 | 0 |

描画・診断のカウンターはすべて一致した。時間差の再現性は未評価。

### 改善前の最終行 JSON

```json
{"area":"avatar-player","metrics":{"longest_steady_frames_cold_ms":{"value":0.7401,"unit":"ms","better":"lower"},"longest_first_render_ms":{"value":0.0507,"unit":"ms","better":"lower"},"pose_calls_before_first_render":{"value":1,"unit":"count","better":"higher"},"stub_startup_ms":{"value":9.6858,"unit":"ms","better":"lower"},"video_frame_us":{"value":4.7312,"unit":"us","better":"lower"},"video_draws_per_1000_frames":{"value":11090.5833,"unit":"count","better":"lower"},"video_transforms_per_1000_frames":{"value":8279.1667,"unit":"count","better":"lower"},"video_canvas_per_1000_frames":{"value":0,"unit":"count","better":"lower"},"video_video_per_1000_frames":{"value":0,"unit":"count","better":"lower"},"video_mouthPoseAt_per_1000_frames":{"value":505.1667,"unit":"count","better":"lower"},"video_mouthMatrix_per_1000_frames":{"value":505.1667,"unit":"count","better":"lower"},"video_mouthDraws_per_1000_frames":{"value":0,"unit":"count","better":"lower"},"video_faceSpot_per_1000_frames":{"value":852.8333,"unit":"count","better":"lower"},"still_speaking_frame_us":{"value":2.639,"unit":"us","better":"lower"},"still_idle_frame_us":{"value":0.5474,"unit":"us","better":"lower"},"diagnostics_five_minute_events":{"value":20,"unit":"count","better":"lower"},"diagnostics_five_minute_stalls":{"value":20,"unit":"count","better":"lower"},"diagnostics_five_minute_storage_bytes":{"value":2301,"unit":"bytes","better":"lower"},"diagnostics_hour_ms":{"value":1262.0052,"unit":"ms","better":"lower"},"diagnostics_hour_events":{"value":20,"unit":"count","better":"lower"},"diagnostics_hour_stalls":{"value":20,"unit":"count","better":"lower"},"diagnostics_hour_storage_bytes":{"value":2301,"unit":"bytes","better":"lower"},"diagnostics_hour_storage_writes":{"value":2400,"unit":"count","better":"lower"},"diagnostics_peak_timers":{"value":1,"unit":"count","better":"lower"},"diagnostics_peak_callbacks":{"value":1,"unit":"count","better":"lower"},"diagnostics_pending_callbacks_after_hold":{"value":0,"unit":"count","better":"lower"}}}
```

## 退行チェックと残存課題

- 新規テストは `95c8dd5` で4件通過、改善前は1件通過・3件失敗、改善後は4件通過。既存の描画順、画像共有、発話時刻に対する口パク・身ぶりは既存テストでも確認した。
- 指定の確認コマンドは終了コード0。記録ファイルと見出しの存在、`node --test tests/*.test.cjs` の166件通過、`avatar_player` と `avatar_core` の60秒制限付きクイックベンチの最終行 JSON を確認した。
- 一覧の先頭側に無応答の画像がある場合、その結果を待つ。後続が先に失敗しても一覧順を維持するためで、このケースの待ち時間にはタイムアウトを追加していない。
- Windows 実機のブラウザでの画像イベント、動画デコード、静止画切り替えの表示、および OBS の取り込み中のフレーム落ち・音声同期は未検証。
