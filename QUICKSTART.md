# 配信サーバー クイックスタート

PowerShell で、このリポジトリのフォルダーを開いて実行します。サーバーと配信用画面は別々です。`open-tv.ps1` はサーバーを起動しません。

## 1. サーバーを起動する

```powershell
.\start.ps1
```

`start.ps1` は `UV_LINK_MODE=copy` と `PYTHONUTF8=1` を設定してから `uv run --link-mode=copy server.py` を実行します。このウィンドウは起動したままにします。次の表示が出れば待受完了です。

```text
Uvicorn running on http://127.0.0.1:17863
```

スクリプトが実行ポリシーで拒否された場合は、同じフォルダーで次を使います。

```powershell
$env:PYTHONUTF8='1'
$env:UV_LINK_MODE='copy'
uv run --link-mode=copy server.py
```

## 2. 配信用画面を開く

サーバー起動後、別の PowerShell で同じフォルダーを開き、次を実行します。

```powershell
.\open-tv.ps1
```

`http://127.0.0.1:17863/health` に繋がることを確認してから、通常の Chrome とは別のプロファイルで配信用 Chrome を開きます。自動再生は許可済みです。サーバーが止まっているときは `AITuber server is not running` で終了します。

## 3. 開く URL

- チャット: http://127.0.0.1:17863/
- TV: http://127.0.0.1:17863/ブラウン管TV_配信プラットフォーム.html
- 稼働状態: http://127.0.0.1:17863/health

チャットと TV は別ウィンドウにし、TV は表示したままにします。TV が非表示になると、進行中の発話はキャンセルされます。再生権と OBS の切り替えは README の「起動」を参照してください。

## 4. 止める

サーバーを起動した PowerShell で Ctrl+C を押します。
