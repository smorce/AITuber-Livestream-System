---
name: tv-live-repro
description: TV の画面（ブラウン管TV_配信プラットフォーム.html）の不具合（コンソールのエラー・警告、アバターの体の映像の止まり、口パクの乱れなど）を、本番サーバーと画面付きの Chrome で実際にチャットを送って再現・比較する手順。デバッグや修正の確認では、まずこれで再現してから直し、直した後も同じ手順で前後を比べる。
---

# 本物の流れで再現する（TV の画面のデバッグ）

画面を出さない Chrome や、WebSocket・音声を差し替えた試験では再現しない不具合がある
（例: `ERR_CACHE_OPERATION_NOT_SUPPORTED` はディスクのキャッシュが温まった画面付きの Chrome でだけ出た）。
デバッグでは次の手順で、LLM・音声合成・再生まで本物の流れを通して確かめる。

## 1. 準備

- サーバーの状態: `curl -s http://127.0.0.1:17863/health`。
- **本番サーバーを止める・再起動するときは、毎回ユーザーに確認する**（配信中のことがある）。
  起動中のプロセスは PowerShell で探す:
  `Get-NetTCPConnection -LocalPort 17863 -State Listen` → `OwningProcess`。
- 再生を担当する TV の画面は、最初に開いた 1 つだけ。ユーザーの TV のタブが開いていると、
  こちらの Chrome の TV の画面は再生しない。閉じてもらうか、確認してから進める。
- Playwright は `node_modules` にある。スクリプトの実行は `NODE_PATH="<リポジトリ>/node_modules"` を付ける。

## 2. 流す

```bash
NODE_PATH="$(pwd)/node_modules" node .claude/skills/tv-live-repro/scripts/drive.cjs \
  "<scratchpad>/prof_<ラベル>" <ラベル> [文章ファイル] [--rounds N] [--reload-at N]
```

- DevTools を開いた画面付きの Chrome で TV の画面（左、DevTools 付き）とチャット画面（`/`、右）を**別々のウィンドウ**で重ならないように開き、チャットの入力欄に書いて Enter で送る。
  **同じウィンドウの別タブにしない**: 裏に回った TV のタブは hidden=false のまま描画が約 2fps に絞られ、本物でない止まりが出る。
- TV の画面には計測を差し込む（`[probe]` で始まるログ）: 描画（rAF）が 0.2 秒より空いたとき（`raf gap`）、見える・見えないの切り替わり、
  動画の `play()` から最初のコマまでの時間と直前の seek・読み込み開始からの経過（`play-latency ... idle=`）、コマの時刻が実際に進み始めるまでの時間（`moving`）。
  SUMMARY の `rafGaps` が数個（起動直後）より多ければ、その実行は描画が絞られていて比較に使えない。
  1 件ごとに「音声再生完了」（または失敗・中止）まで待つ。
- 2 秒ごとに、メモリ・CPU・GPU（本体、動画デコーダー、GPU メモリ）・C ドライブの空きを記録する（log.json の `kind:"resource"`、SUMMARY の `...Min` は実行中の最小）。
  止まりの有無を比べるときは、この空きが同じくらいの実行どうしで比べる。
- 既定の文章は 8 件（お礼・驚き・照れ・説明・困り顔・意気込み・考える・手を振る）で、身ぶりが一通り出る。
  文章ファイルは 1 行 1 件。
- 途中（既定は半分）で TV の画面を開き直す。キャッシュが温まった状態の不具合はここで出る。
- Chrome を 2 つ起動し、LLM も動くのでメモリを使う。空きが少ないと Claude Code がバックグラウンドの実行を止めることがある。
- 長くかかる（1 件 20〜60 秒）ので `run_in_background` で実行し、終わりの通知を待つ。
- 出力: 最後に `SUMMARY {...}`（ERR_CACHE・止まり・4xx・失敗した通信・エラー・警告の数）。
  詳しい記録は `<プロファイル>-log.json`、最後の TV の画面は `<プロファイル>-tv.png`。
- プロファイルのフォルダーは毎回新しくする（前の実行のキャッシュを持ち越さないため）。比べる 2 本は同じ条件にそろえる。

## 3. 止まりを読む

```bash
PYTHONUTF8=1 python .claude/skills/tv-live-repro/scripts/stalls.py --since <流し始めた時刻> --last 10
```

TV の画面がサーバーへ送る `.runtime/video-diagnostics.jsonl` の止まりを、止まる直前の様子（trace）と
ページがしたこと（marks）付きで出す。列と印の意味はスクリプトの先頭に書いてある。
コマ落ち（dropped/total）が多いものと、切り替え（marks の 2）直後に readyState が 1 のものは原因が違う。

## 4. 修正の前後を比べる

- 同じ文章・同じ回数・新しいプロファイルで、修正前と修正後を 1 本ずつ流し、SUMMARY を表にする。
- サーバー側の修正前を動かすときは、作業ツリーを戻さず、scratchpad に小さな起動スクリプトを置いて
  その場で値を差し替える（例: `import server; server.ASSET_CACHE.pop('.mp4'); uvicorn.run(server.app, host='127.0.0.1', port=17863)`、
  `PYTHONPATH=.` を付けてリポジトリから実行）。
- ブラウザ側（`web/*.js`）の修正前は、`git stash` せずに `git show HEAD:web/xxx.js` を別ポートの配信や
  Playwright の `page.route` で差し替える。

## 5. 片付け

- 比べるために起動したサーバーを止め、本番サーバーを修正後のコードで戻す。Claude のセッションが終わっても
  止まらないよう、ユーザーの環境と同じく別ウィンドウで起動する:
  `Start-Process powershell -WorkingDirectory <リポジトリ> -ArgumentList '-NoExit','-ExecutionPolicy','Bypass','-File','.\start.ps1'`
- 戻した後、`/health` と、直した点（応答ヘッダーなど）を確かめてから報告する。
- 結果は、前後の数の表と、直ったもの・直っていないものを分けて報告する。
