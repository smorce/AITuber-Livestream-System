# 映像停止の連鎖（stall→seek）と長時間運転での蓄積の調査（2026-12-15）

対象: `web/avatar-core.js`・`web/avatar-player.js`（seek の判断）、`web/tv-controller.js`（蓄積の点検のみ）、`tools/video_diag_report.py`（集計）。
取り込み済みのコミット: T1 `a5a19f9`（テスト）・`4c6ba42`（修正）、T2 `7a5ead5`・`321e0a1`、T3 `76c214c`・`00a4814`（テストのみ）、T4 `90be158`（テスト）・`47cfd06`（修正）。
環境は WSL2（Linux 6.18.58.1-microsoft-standard-WSL2）、Node.js 22.21.0、CPython 3.12.3。ブラウザ・GPU は使っていない（bench の harness とスタブの動画要素）。

## 1. ユーザーの観察と診断記録の概要

- 観察: 「リロードすると軽くなる」「一度止まるとしばらく止まり続ける」。
- 診断記録 `.runtime/video-diagnostics.jsonl`（ユーザー環境の実ファイル、12-14 21:32〜12-15 12:16 JST）は 187 行・壊れた行 0・run 29。
  種類別は stall 50・seek 44・switch 32・start 29・end 29・gap 2・frameLag 1。
- stall の長さは平均 0.423 秒・中央値 0.392 秒・最大 1.0 秒。seek の drift は平均 0.516 秒・中央値 0.509 秒（閾値 `VIDEO_SEEK`=0.5 秒をわずかに超えたところで飛んでいる）。
- 最適化の前後（run の開始時刻で分けた）:

| 区間 | run | stall | seek | run あたり stall | 連鎖のある run |
|---|---:|---:|---:|---:|---:|
| 12-14 21:32〜12-15 01:18（第3便の取り込み 03:07 より前） | 18 | 44 | 38 | 2.44 | 4 |
| 12-15 11:06〜12:16（第7便の取り込み 10:25 以降） | 11 | 6 | 6 | 0.55 | 0 |

  run の長さは 1〜63 秒（多くは約8秒）で、60分以上続けた run は記録にない。後半の run は短いものが多く、件数の差には運転条件の差も含まれる。

## 2. 連鎖の原因

`python tools/video_diag_report.py <実ファイル>` の結果（数字のみ）:

| 項目 | 値 |
|---|---:|
| 連鎖（同じ run・同じ動画で seek→stall→seek、各1.5秒以内） | 9 件 |
| 連鎖のある run | 4 / 29（0.138） |
| run ごとの stall+seek+switch の件数分布 | 0件: 13、1〜2件: 4、3件以上: 12 |
| seek 時のコマ落ち率（dropped/total）の中央値 | 0.434 |
| 60分ごとの run あたり stall（記録の最初から） | 0時台 2.444（9 run）、3時台 2.444（9 run）、13時台 0.286（7 run）、14時台 1.0（4 run） |

連鎖9件の内訳は、最初の seek から stall まで 84〜383 ms、stall から次の seek まで 45〜1084 ms、続く seek の drift は 0.500〜0.514 秒。
1つの run（stall 14・seek 16）に5件が集中していた。

読み取り: drift が 0.5 秒を超えると予定の位置（`state.time`）へ seek する → seek の復号の間は描画が止まる（stall）→
seek が済んだ時点で予定はその所要時間ぶん先に進んでいて、また約 0.5 秒遅れている → 次の seek、の繰り返し。
復号が実時間に追いつかない端末では速さの補正（`VIDEO_CATCH`）でも遅れが縮まらず、連鎖が続く。
「リロードで軽くなる」は、リロードで再生器の状態と遅れが一度リセットされるためと考えられる（実機では未確認）。

## 3. 対策B: seek の先読みと再 seek の抑止（`4c6ba42`）

- `avatar-core.js` に副作用のない `videoSeekPlan(drift,{homing,skips,time,clip,cost,since},limit,cooldown)` を追加。
  - skips（使う範囲より前の止まったコマにいる）: 従来どおり予定の位置へ飛ぶ（先読み・待ちなし）。
  - drift 起因の seek（判定は従来の `videoSeek` と同じ）: 飛び先を `time + clamp(cost, 0, VIDEO_SEEK)` にする（`clip.out` か `duration` まで）。cost はこの再生器の直近の seek の所要秒（未計測は 0 扱い）。
  - drift 起因の seek を終えてから `VIDEO_SEEK_COOLDOWN`（1秒）の間は、|drift| ≤ 2×`VIDEO_SEEK`（1秒）なら飛ばずに速さの補正で追う。
- `avatar-player.js` は再生器ごとの seek の所要時間（代入から新しいコマを描けるまで）と終えた時刻を WeakMap に持つ。切り替え時の頭出し・hold・preseek・seek の記録は変えていない。
- 再現テスト `tests/avatar-video-chain.test.cjs`（seek 0.45 秒、復号は実時間の 0.95 倍まで、drift 0.6 秒を与えて3秒流す）:
  - 修正前は失敗: 最初の seek の後に 0.501 秒の seek が約1.3秒ごとに続いた（`[[0.601,0.61,0.01],[0.501,1.913,1.412],[0.501,3.215,2.714]]`）。
  - 修正後は通過: 続く seek は 1 回（冷却後に先読み付きで1回、以後なし）。小さいずれ・hold・homing・skips の回帰と `videoSeekPlan` の単体テストも通過。

## 4. 蓄積C: 長時間運転で増え続けるもの

### tv-controller（`tests/tv-accumulation.test.cjs`、テストのみ追加・コード変更なし）

発話200回（取り消し・失敗・clear・再接続を含む）の最初・最後・最大はすべて同じ値だった:
video のリスナー 15、speech のリスナー 3（ピーク 5）、document 3、window 1、要素 1、未発火の timeout 1（ピーク 3）、interval 2、video 要素 4（作成 2）、
生きた Blob URL 0、接続済みソース 0、開いた WebSocket 1、診断のリスナー 1。既に見た発話IDの記録は 1000 件で古いものから消えることも固定した。増え続けるものはなかった。

### 動画要素（`tests/avatar-video-retention.test.cjs`、`90be158` テスト → `47cfd06` 修正）

実際の videos.json の graph（239 クリップ）に、シード固定の発話を300回流して測った。

- 解放漏れ: 追い出すときに映っていたため残した動画要素が、切り替えで映らなくなっても src を持ったまま残っていた（loaded に無い孤児、最大1個）。
  修正前はテストが失敗（孤児 1、生きた要素のピーク 42 > 41）。`47cfd06` で、映らなくなった時点でそのクリップが loaded に無ければ手放すようにし、孤児 0・ピーク 41 になった。
- ほかの上限: 未解除の rVFC 0、videoEvents 0、stalls 20（上限 20）、描画の状態（frameElement・poseElement・frameWatch）は追い出した要素を握り続けない。

### VIDEO_KEEP の計算比較（修正後、300発話）

| VIDEO_KEEP | 生きた要素のピーク | 作った要素 | 作り直し（再取得） | 孤児 |
|---:|---:|---:|---:|---:|
| 40 | 41 | 280 | 172 | 0 |
| 24 | 25 | 444 | 336 | 0 |
| 16 | 17 | 557 | 449 | 0 |

`VIDEO_KEEP`=40 は据え置いた。理由:
- 生きた要素数は修正後 KEEP+1 で頭打ちになり、増え続けない（長時間運転の重さの原因ではない）。
- 24 にすると作り直しが 172→336（約2倍）、16 では 449（約2.6倍）に増える。作り直しは動画の再取得と最初のコマの復号を伴い、切り替え直後の停止を増やす側に働く。
- 減らして得られるのは同時に持つ要素とデコーダ・メモリだが、その量は実ブラウザでしか測れない。

トレードオフ: KEEP を下げる → メモリ・デコーダ数は減るが、再取得と切り替え時の停止件数は増える。上げる → その逆。実機の比較は下記5の項目で行う。

## 5. Windows 実機での最終確認項目

1. リロードなしで60分以上連続運転し、`python tools/video_diag_report.py` の `hourly`（60分ごとの run あたり stall 数）が時間とともに増えないか。
2. 停止の後の連鎖（seek→stall→seek）が `chains` で 0 件か。続く seek の drift が 0.50〜0.51 秒で並ばないか。
3. ブラウザのタスクマネージャ（Shift+Esc）で、タブのメモリと GPU プロセスのメモリが運転時間とともに増え続けないか。`chrome://media-internals` で生きたプレーヤー（デコーダ）数が `VIDEO_KEEP`+1 前後で頭打ちか。
4. Game Bar 録画あり/なしで同じ動画順の停止率を比べる（TASKS.md の「2026-12-14 映像停止の調査」の行）。
5. `VIDEO_KEEP` を 40/24/16 で比べる（再取得・停止件数・切替 p95・ブラウザのメモリ。TASKS.md の既存行）。上の計算比較の作り直し回数と合わせて判断する。

## 確認コマンド

```sh
node --test tests/avatar-video-chain.test.cjs tests/avatar-video-retention.test.cjs tests/tv-accumulation.test.cjs
python tools/video_diag_report.py .runtime/video-diagnostics.jsonl
```
