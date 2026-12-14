# avatar-core（web/avatar-core.js）の最適化記録 2026-12-15

領域名(area): `avatar-core`。対象は web/avatar-core.js の純粋関数群（発話開始時の口の計算・動画の予定・口の位置・コマごとの関数）。

## 環境

| 項目 | 値 |
|---|---|
| OS | Linux 6.18.58.1-microsoft-standard-WSL2（Windows 上の WSL2） |
| CPU | Intel Core i7-14700KF（28 論理コア） |
| node | v22.21.0 |
| python | 3.12.3（uv。この領域の計測には使わない） |

## 計測コマンド

```sh
# 改修後（既定で web/avatar-core.js）
node bench/avatar_core.bench.cjs
# 改修前（HEAD 95c8dd5 の実装を取り出して同じ計測にかける）
git show 95c8dd5:web/avatar-core.js > /tmp/avatar-core-head.js
AVATAR_CORE=/tmp/avatar-core-head.js node bench/avatar_core.bench.cjs
# 短い構成（20秒以内。実測 約1.5秒）
BENCH_QUICK=1 node bench/avatar_core.bench.cjs
# 等価性（改修前の出力とのビット一致）
node --test tests/avatar-core-perf.test.cjs
```

- 入力：合成音声（固定 seed の mulberry32。2つのフォルマントを持つ有声音の音節と無音・小さな雑音を並べ、Float32Array で作る。ステレオは右を 0.8 倍＋小さな雑音）、24kHz/48kHz × 10/30/60 秒 × モノラル/ステレオ。動画は実データ avatar/rose/videos/videos.json（239 クリップ・15 キーフレーム）、身ぶり 1/5/20 個を 60 秒に散らす（seed 固定）。
- 各指標は関数ごとに 5〜7 回測った中央値。これを改修前・改修後それぞれ 3 回実行し、その中央値を表に載せた。
- ヒープは `node --expose-gc` の子プロセスで、全 239 クリップの steadyFrames（mouthPoseAt の初回）の前後の `heapUsed + arrayBuffers` の差（3 回の中央値）。型付き配列の中身は V8 ヒープの外に置かれるので arrayBuffers も足す。
- コマごとの関数は、96fps・60 秒の発話の時刻を順になめる呼び出しを 1 回あたりの µs にした。

## 改善前・改善後の比較（改善前 = HEAD 95c8dd5、改善後 = この変更。3回実行の中央値）

| 指標 | 単位 | 改善前 | 改善後 | 倍率 |
|---|---|---|---|---|
| mouthLevels_24k_10s_mono | ms | 0.191 | 0.181 | 1.06x |
| mouthTrack_24k_10s_mono | ms | 4.305 | 2.8 | 1.54x |
| mouthLevels_24k_10s_stereo | ms | 0.299 | 0.3 | 1.00x |
| mouthTrack_24k_10s_stereo | ms | 3.312 | 2.565 | 1.29x |
| mouthLevels_24k_30s_mono | ms | 0.469 | 0.747 | 0.63x |
| mouthTrack_24k_30s_mono | ms | 10.029 | 7.203 | 1.39x |
| mouthLevels_24k_30s_stereo | ms | 0.932 | 0.918 | 1.02x |
| mouthTrack_24k_30s_stereo | ms | 8.51 | 7.319 | 1.16x |
| mouthLevels_24k_60s_mono | ms | 0.945 | 0.929 | 1.02x |
| mouthTrack_24k_60s_mono | ms | 20.233 | 13.43 | 1.51x |
| mouthLevels_24k_60s_stereo | ms | 1.935 | 1.875 | 1.03x |
| mouthTrack_24k_60s_stereo | ms | 21.167 | 11.328 | 1.87x |
| mouthLevels_48k_10s_mono | ms | 0.298 | 0.314 | 0.95x |
| mouthTrack_48k_10s_mono | ms | 3.987 | 2.084 | 1.91x |
| mouthLevels_48k_10s_stereo | ms | 0.599 | 0.6 | 1.00x |
| mouthTrack_48k_10s_stereo | ms | 2.993 | 2.433 | 1.23x |
| mouthLevels_48k_30s_mono | ms | 0.903 | 0.94 | 0.96x |
| mouthTrack_48k_30s_mono | ms | 8.921 | 10.347 | 0.86x |
| mouthLevels_48k_30s_stereo | ms | 1.86 | 1.887 | 0.99x |
| mouthTrack_48k_30s_stereo | ms | 9.773 | 12.334 | 0.79x |
| mouthLevels_48k_60s_mono | ms | 2.043 | 1.863 | 1.10x |
| mouthTrack_48k_60s_mono | ms | 18.487 | 20.762 | 0.89x |
| mouthLevels_48k_60s_stereo | ms | 4.283 | 4.119 | 1.04x |
| mouthTrack_48k_60s_stereo | ms | 20.582 | 20.655 | 1.00x |
| vowelOf_48k_40ms | us | 15.869 | 8.749 | 1.81x |
| smoothShapes_60s | us | 9.109 | 4.934 | 1.85x |
| videoRoute_all_pairs_cold | ms | 2.614 | 1.516 | 1.72x |
| videoRoute_all_pairs_warm | ms | 3.11 | 0.548 | 5.68x |
| videoLead_60s_1cues | ms | 0.038 | 0.005 | 7.60x |
| videoPlan_60s_1cues | ms | 6.757 | 2.811 | 2.40x |
| videoSpeech_60s_1cues | ms | 5.962 | 2.425 | 2.46x |
| videoLead_60s_5cues | ms | 0.012 | 0.005 | 2.40x |
| videoPlan_60s_5cues | ms | 29.519 | 7.425 | 3.98x |
| videoSpeech_60s_5cues | ms | 26.727 | 2.892 | 9.24x |
| videoLead_60s_20cues | ms | 0.012 | 0.006 | 2.00x |
| videoPlan_60s_20cues | ms | 415.397 | 21.356 | 19.45x |
| videoSpeech_60s_20cues | ms | 415.593 | 21.86 | 19.01x |
| steadyFrames_all_clips | ms | 72.255 | 9.41 | 7.68x |
| steadyFrames_heap_all_clips | MB | 5.578 | 2.088 | 2.67x |
| mouthState_per_call | us | 0.051 | 0.033 | 1.55x |
| mouthMixAt_per_call | us | 0.013 | 0.013 | 1.00x |
| openingAt_per_call | us | 0.007 | 0.007 | 1.00x |
| jawAt_per_call | us | 0.007 | 0.007 | 1.00x |
| videoAt_per_call | us | 0.025 | 0.029 | 0.86x |
| faceWeights_per_call | us | 0.057 | 0.056 | 1.02x |
| breathAt_per_call | us | 0.015 | 0.015 | 1.00x |
| bodyMotion_per_call | us | 0.03 | 0.03 | 1.00x |
| avatarOpacity_per_call | us | 0.006 | 0.006 | 1.00x |
| mouthPoseAt_per_call | us | 0.038 | 0.028 | 1.36x |
| mouthMatrix_per_call | us | 0.012 | 0.012 | 1.00x |
### mouthTrack の補足（A/B を交互に実行した中央値。ベンチの表は JIT と GC の順序でぶれる）

上の表の mouthTrack_48k_30s/60s は、改善後が遅く見える回があった（同じ処理でも実行順で ±20% ほどぶれる）。
同じプロセスで mouthTrack だけを 21 回測り、改修前・改修後を交互に2回ずつ実行した結果：

| 構成（48kHz・60秒） | 改善前 | 改善後 |
|---|---|---|
| ステレオ | 29.8 / 27.8 ms | 25.3 / 23.5 ms |
| モノラル | 21.9 / 20.0 ms | 15.2 / 13.9 ms |
| 2ch の平均化だけ（変更なし。参考） | 7.0 / 6.6 ms | 7.4 / 7.9 ms |

残りの時間の大半は、チャンネルを Float32Array に平均する部分と、11MB の配列確保による GC（下の「残存課題」）。

## 施策ごとの効果

| 施策 | 対象 | 効果（改善前 → 改善後） |
|---|---|---|
| videoChain：予定ごとの steps を配列の写し（`[...s.steps, step]`）から連結リスト（`{step,prev}`）にし、最後に1回だけ配列へ並べ直す | videoPlan/videoSpeech | GC と確保が減る。下の枝刈りと合わせて 20 身ぶり 415 → 21 ms |
| videoChain：`s.cost+timing`（part.cost ≥ 0 なので下限）が既にある同じキーの予定以上なら、残りのしゃべり待ちの split を打ち切る。費用は下がる一方なので break でよい | 同上 | 1 回の予定で 1,000 万回あった fill の反復のうち、split に進むのは約 35 万回だけだった。その残りを打ち切る |
| videoChain：着く時刻の候補とその `toFixed(3)` をタグごとに1回だけ作る。キーフレーム×タグの道（videoRouteToTag）を呼び出しの間だけ覚える | 同上 | toFixed が 15.8 万回 → タグごとに約 30 回 |
| videoChain の最後の選択：s.cost が今の最良以上の予定は飛ばし、候補 {x,rate} を配列にせず1つずつ試す | 同上 | 予定×しゃべり待ちごとの約 14 個のオブジェクト確保をなくす |
| videoRoute：clips 配列ごとに WeakMap で (from,to) の結果を覚える。各動画の from/to/duration を覚えたときの値と毎回比べ、1つでも違えば（追加・削除を含む）作り直す。写しを返す。from ごとの動画番号表で Dijkstra の隣をなめる | videoRoute/videoLead/videoPlan | 全キーフレーム対 225 回：初回 2.6 → 1.5 ms、2回目以降 3.1 → 0.55 ms。videoLead 0.038 → 0.005 ms |
| steadyFrames：slice/map/sort をやめ、前後 span コマ（最大5点）で「自分より小さい値＋前にある同じ値の数＝span」の値を中央値とする（並べ替えなし。安定ソートと同じ要素を選ぶので -0/0 も一致）。結果は Float64Array（4×コマ数）に置く。4つの数でない・NaN を含むコマがあれば元の実装に戻す | mouthPoseAt | 全クリップ 72 → 9.4 ms、ヒープ 5.58 → 2.09 MB。1 回あたり 0.038 → 0.028 µs |
| envelope/vowelOf：作業配列（y・R・a・next・包絡）を使い回し、`a.slice()` をやめる（next.set(a) で同じ値に写す）。帯ごとの cos/sin を rate ごとに1回だけ表にする。母音の手本を Object.entries せず前もって並べる | mouthTrack | vowelOf 15.9 → 8.7 µs |
| mouthOpenings/closeWideValleys：`Math.max(...db.slice())` を配列を作らない maxOf にする（NaN・±0 も Math.max と同じ） | mouthTrack | mouthTrack（A/B）48k 60s モノラル 約 21 → 14.5 ms |
| smoothOpenings：`for(const j of [i-1,i+1])` の配列をやめて2回に展開 | mouthTrack | 小（mouthTrack の一部） |
| smoothShapes：Set.has を文字列比較の関数に | smoothShapes | 9.1 → 4.9 µs（60秒） |
| blipAt：`[c0,c1].filter().sort()[0]` を2候補の比較に（安定ソートと同じく、同じ距離なら前のコマ） | mouthState | 0.051 → 0.033 µs |
| videoAt：`segments.find(閉包)` を for ループに | videoAt | ベンチ（呼び出し元が多い文脈）0.025 → 0.029 µs、単独の小さな計測でも 19 → 22 ns とわずかに遅い。確保は減るが速くはならない（下の「採らなかった／効かなかった施策」） |

### 採らなかった／効かなかった施策

- faceWeights の文字列を face オブジェクトごとに数の配列へ変換してキャッシュ（WeakMap）：単独の計測で 33 ns → 61 ns と遅くなったので戻した。`+text[i]` の1文字は V8 の数字文字列（配列添字のハッシュを持つ）で十分速く、WeakMap を引く方が高くつく。
- mouthTrack のチャンネル平均で、2の累乗のチャンネル数なら割り算を逆数の掛け算に（結果は同じ）：差が出なかった（メモリと Float32 変換で律速）ので戻した。`channels.length` の取り出しを外へ出すのも差なし。
- mouthPoseAt の結果を Float64Array でなく倍精度の普通の配列に：1 回あたり差なし。Float64Array のままにした。
- mouthLevels：内側ループは既に確保なし（文字列の配列を返すのは戻り値の形なので変えない）。改修せず。
- mouthMixAt・openingAt・jawAt・breathAt・bodyMotion・avatarOpacity・mouthMatrix：返すオブジェクト・配列は戻り値の形そのもので、内部の確保はない。改修せず（1 回 0.006〜0.03 µs）。
- videoChain の Map キー（`to+'|'+toFixed(3)`）を数値に：next の Map の挿入順（＝次の状態の順）を保つ仕組みが別に要るので今回は見送り（次便案）。

## 退行チェック

- `node --test tests/*.test.cjs`：134 件すべて成功（既存テストの期待値は変えていない）。
- tests/avatar-core-perf.test.cjs：改修前（95c8dd5）の実装で作った tests/fixtures/avatar-core-perf-golden.json と、改修後の出力が全ケースでビット一致（数値は往復できる最短表記で比べ、-0/NaN/Infinity も区別）。対象：mouthLevels・mouthTrack・mouthShapes（24k/48k、3/10 秒、モノ/ステレオ、閾値違い、無音・空）、vowelOf 720 区間（24k/44.1k/48k）、smoothShapes・settleSmallMouths・smoothOpenings、videoRoute（全 15×15 対と、動画の時間・行き先を書き換えた後・結果を書き換えた後）、videoLead/videoPlan/videoSpeech（身ぶり 0/1/3/5/20 個、4〜60 秒、しゃべり待ちのないキーフレームを含むグラフ＝videoChain を使わない経路）、mouthState（jaw なし・mouthLead なし・NaN・負の時刻）、mouthMixAt・openingAt・jawAt・jawTrack・shapeAt・videoAt（止める区間を含む）・breathAt・bodyMotion・avatarOpacity・faceWeights（全 239 クリップと、数字以外の文字・face なし）、mouthPoseAt・mouthMatrix（全 239 クリップ、-0 と NaN を含むコマ）。
- `uv run ... pytest -q tests`：249 passed, 13 xfailed。
- mp4/png/wav の変更なし。module.exports の名前・引数・戻り値の形は変えていない。口パクのタイミング・身ぶり・フォールバック順序・既定値は変えていない（上の等価性で確認）。

## Rust/WASM の見積もりと判断

- 実測で CPU 律速だったのは、(1) videoChain の DP（20 身ぶり 60 秒で 415 ms → 改修後 21 ms）と (2) mouthTrack（48k 60 秒で約 14〜25 ms）。
- (1) は Map・文字列キー・オブジェクトの組み立てが主で、数値計算ではない。WASM にしても JS との受け渡し（graph・cues・結果の区間）の直列化が要り、改修後の 21 ms から縮むのは見積もりで 2 倍程度、発話ごとに1回だけの処理なので効果は小さい。
- (2) の残りはチャンネル平均（メモリ律速。約 7 ms）と envelope（1 コマ数 µs）。WASM の SIMD で平均と自己相関を 2〜3 倍にできても、発話開始時の 1 回で 5〜10 ms の短縮にとどまり、Float32Array を WASM のメモリへ写す費用（48k 60s ステレオで 23 MB）が相殺する。
- 判断：採らない（cargo 未導入でもあり、ビット一致の保証も難しくなる）。

## 残存課題と未実施の理由

- mouthTrack のチャンネル平均（Float32Array 11 MB の確保と平均）：モノラルで Float32Array をそのまま使えば省けるが、`0 + (-0) = +0` で -0 のサンプルが +0 になる差が出る（その後の計算に影響はないはずだが、ビット一致を確かめきれていない）ので見送り。
- videoChain の文字列キー（`to+'|'+toFixed(3)`）と Map の参照が残りの大半（20 身ぶりで約 20 ms）。
- videoRoute の覚えた結果の確認は呼び出しごとに 239 クリップ×3 値を比べる（約 0.3〜0.5 µs）。グラフが変わらないことを呼び出し側が保証できれば省ける。
- ベンチの合成音声は母音判定が「う」に偏る（48k 60s で u 717 / o 174 / half 48 / closed 501）。vowelOf の計算量は母音によらないので時間の計測には影響しないが、判定の分岐の網羅は等価性テスト側の多様な区間で補っている。

## 次便への具体的な実装案

1. videoChain の状態キーを、キーフレーム番号と時刻の番号（時刻の toFixed(3) の文字列ごとに振った番号。丸めを変えないため）からなる数値にし、`Map<number,state>` と挿入順の配列を別に持つ（今の次状態の順を保つ）。20 身ぶりで 21 ms → 10 ms 前後の見込み。
2. mouthTrack のモノラル入力（Float32Array 1 本）で平均の写しを省く。-0 のサンプルを含む合成音声で、shapes/openings が一致することを等価性テストに足してから行う。
3. avatar-player.js 側（T2 の担当）で videoSpeech を発話ごとに同じ graph オブジェクトで呼べば、videoRoute の覚えた結果が効く（現状もそうなっているはず。T2 で確認）。
4. ベンチの合成音声に、母音ごとの手本の包絡に近いフォルマント（基準音声の分析値）を使い、母音判定がばらける入力を足す。

## Windows 実機 / OBS / Speech.cpp で未検証の事項

- 計測は WSL2 上の node v22.21.0 のみ。OBS のブラウザソース（CEF の Chromium と V8 の版が違う）や Windows の Chrome での時間・ヒープは未計測。特に WeakMap・Float64Array の速さは V8 の版で変わりうる。
- Speech.cpp・SoulX の実際の音声（24kHz/48kHz）での mouthTrack の時間は未計測（合成音声のみ）。出力のビット一致は合成音声と実データの動画グラフで確認した。
- OBS での 96fps 描画中のフレーム時間（mouthState・mouthPoseAt・videoAt を含む1コマの処理時間）への効果は未確認。いずれも 1 回 0.03 µs 程度で、描画全体に対しては小さい。

## 第2便

### 環境と計測コマンド

WSL2（Linux 6.18.58.1-microsoft-standard-WSL2、x86_64）、Intel Core i7-14700KF（28 論理コア）、Node.js v22.21.0。比較元は B 取り込み直後の `d2cbd26`。変更前に作業コピーで短縮ベンチを1回実行し、変更後に同じ短縮ベンチを実行した。旧版のファイルを取り出して残り2組を実行し、組ごとに実行順を入れ替えた。

```sh
# 改善前の作業コピー、改善後の作業コピーで実行
BENCH_QUICK=1 node bench/avatar_core.bench.cjs
# 改善前の追加計測
git show d2cbd26:web/avatar-core.js > /tmp/avatar-core-second-before.js
AVATAR_CORE=/tmp/avatar-core-second-before.js BENCH_QUICK=1 node bench/avatar_core.bench.cjs
```

### 改善前・改善後

短縮ベンチの対象指標とステレオの比較値。各列は3回実行した中央値（各実行は原則5試行の中央値、`videoPlan_60s_20cues` は3試行）。

| 指標 | 単位 | 改善前 | 改善後 | 時間の増減 |
|---|---|---:|---:|---:|
| mouthTrack_24k_10s_mono | ms | 2.865 | 1.646 | −42.5% |
| mouthTrack_48k_10s_mono | ms | 3.371 | 1.534 | −54.5% |
| mouthTrack_24k_10s_stereo | ms | 2.648 | 2.834 | +7.0% |
| mouthTrack_48k_10s_stereo | ms | 3.580 | 3.669 | +2.5% |
| videoPlan_60s_1cues | ms | 2.636 | 2.460 | −6.7% |
| videoPlan_60s_5cues | ms | 6.704 | 6.853 | +2.2% |
| videoPlan_60s_20cues | ms | 24.096 | 12.740 | −47.1% |
| videoSpeech_60s_1cues | ms | 2.886 | 2.460 | −14.8% |
| videoSpeech_60s_5cues | ms | 2.686 | 3.935 | +46.5% |

### 効果

- `videoChain` はキーフレーム番号とミリ秒の整数からキーを作り、挿入順を保つ `Map` で状態を管理する。通常の係数は 1,000,000、候補時刻の範囲が広い場合は係数も広げる。`Math.round(t*1000)` は 1.0005 秒で `toFixed(3)` と異なったため、`Math.round(Number(t.toFixed(3))*1000)` を採用した。負の側を1ずらして `"-0.000"` の区別を保ち、整数精度を保てない範囲では旧表記から時刻番号を割り当てる。
- `mouthTrack` はモノラルの Float32Array を直接読む。平均経路では −0 が +0 になるが、RMS ではサンプルを二乗し、母音判定の間引きでは +0 から加算するため、−0 と NaN を含むケースでも出力はビット一致した。10 秒入力で 24 kHz は 960,000 バイト、48 kHz は 1,920,000 バイトの一時配列を省く。
- 身ぶり20件の `videoPlan` の改善後は 12.112、12.740、44.750 ms とばらついた。身ぶり5件の `videoSpeech` を同じグラフと `cuesFor(5,60)` で単独計測すると、10回のウォームアップ後の25試行の中央値は、3プロセスで改善前 2.337 / 2.321 / 2.431 ms、改善後 2.132 / 1.987 / 2.307 ms だった。短縮ベンチでの増加はこの条件では再現しなかった。

### 退行チェック

- `tests/avatar-core-perf2.test.cjs` で B 取り込み直後の文字列キー版と、各タグ後の状態の列挙順・値および最終予定を比較した。実素材、丸め境界のあるアンカー、1,000 秒超の発話で一致し、実素材の最終予定は既存ゴールデンにも一致した。
- ミリ秒境界、±0、微小な負の値、1,000 秒以上、安全整数の範囲外で、旧キーとの同値関係を比較した。モノラルは −0 と NaN を含む合成音声、短い入力、空入力を旧平均経路と比較し、口の形と開きを `Object.is` で確認した。
- `node --test tests/*.test.cjs` は既存のゴールデンテストを含めて成功。短縮ベンチの最終行は `area` と `metrics` を含む JSON として検証した。

### 残存課題と未検証の事項

- `videoChain` の丸めには引き続き `toFixed(3)` が必要。短縮ベンチで観測した身ぶり5件の `videoSpeech` の増加要因は未特定。
- ステレオなど複数チャンネルの平均化には引き続き一時配列を使う。
- Windows 実機、Chrome と OBS/CEF での計測、Speech.cpp・SoulX の実音声、30・60 秒の口パク処理は未計測。合成音声と実素材のグラフを使った短縮ベンチで確認した。

## 第4便 D. mouthTrack のステレオ平均バッファ削減

### 環境と再現コマンド

WSL2（Linux 6.18.58.1-microsoft-standard-WSL2、x86_64）、Intel Core i7-14700KF（28 論理コア）、Node.js v22.21.0、V8 12.4.254.21-node.33。比較元は `127133acdbf0`。リポジトリのルートで実行する。各 Node.js プロセスを論理 CPU 6 に固定し、`bench/avatar_core.bench.cjs` の `speechChannels(48000,60,2,1)` で同一入力を生成した。入力生成とモジュール読み込みを計測の外に置き、初回と、その後のウォームアップ10回に続く1回を計測した。前後を独立プロセスで各5回実行し、組ごとに実行順を交互にした。

確保量は別プロセスで `mouthTrack` 呼び出し中の Float32Array コンストラクターを計測し、生成されたバッキングバッファの `byteLength` を記録した。入力の配列、バッファを共有するビュー、Float64Array、JS のヒープ、プロセス全体のピークメモリは計測対象外。比較する両版とも、この呼び出しで観測した Float32Array は平均用の1本だった。

```bash
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"
set -euo pipefail
measure_dir=$(mktemp -d /tmp/avatar-t4.XXXXXX)
git show 127133acdbf0:web/avatar-core.js > "$measure_dir/before.js"
cat > "$measure_dir/measure.cjs" <<'NODE'
const path=require('node:path');
const {speechChannels}=require(path.resolve('bench/avatar_core.bench.cjs'));
const [file,mode]=process.argv.slice(2);
const {mouthTrack}=require(path.resolve(file));
const rate=48000,channels=speechChannels(rate,60,2,1);
const run=()=>mouthTrack(channels,rate);
if(mode==='time'){
  const timed=()=>{
    const start=process.hrtime.bigint();
    const result=run();
    const ms=Number(process.hrtime.bigint()-start)/1e6;
    if(result.shapes.length!==1440)throw new Error('Unexpected frame count');
    return ms.toFixed(3);
  };
  const cold=timed();
  for(let i=0;i<10;i++)run();
  console.log(cold,timed());
}else{
  const NativeFloat32=global.Float32Array,bytes=[];
  global.Float32Array=new Proxy(NativeFloat32,{
    construct(target,args,newTarget){
      const array=Reflect.construct(target,args,newTarget);
      bytes.push(array.buffer.byteLength);
      return array;
    },
  });
  try{run();}finally{global.Float32Array=NativeFloat32;}
  console.log(JSON.stringify(bytes));
}
NODE
for mode in time alloc; do
  for pair in 1 2 3 4 5; do
    order=(before after)
    if (( pair % 2 == 0 )); then order=(after before); fi
    for variant in "${order[@]}"; do
      file="$measure_dir/before.js"
      if [[ $variant == after ]]; then file=web/avatar-core.js; fi
      printf '%s %s %s ' "$mode" "$pair" "$variant"
      taskset -c 6 node "$measure_dir/measure.cjs" "$file" "$mode"
    done
  done
done
```

### 改善前・改善後

各5試行の中央値と観測範囲（最小〜最大）。

| 指標 | 単位 | 改善前 | 改善後 |
|---|---|---:|---:|
| `mouthTrack` 初回 | ms | 41.362（37.243〜45.168） | 28.985（27.112〜29.200） |
| `mouthTrack` ウォームアップ後 | ms | 16.212（14.793〜23.689） | 13.747（12.644〜19.776） |
| ステレオ平均用 Float32Array の実確保量 | バイト | 11,520,000（11,520,000〜11,520,000） | 7,680（7,680〜7,680） |

### 効果と採否

2本の Float32Array 入力で、RMS は必要なサンプルをその場で混合する。母音判定は既存の40 ms窓の値を最大1窓分の Float32Array に書き込み、同じ呼び出し内で使い回す。平均サンプルは第1チャンネルの長さと入力順に従い、+0 から各チャンネルを足すたびに Float32 に丸める。フレーム位置、窓端、RMS の加算順、母音判定と平滑化を維持した。

全5試行で 11,512,320 バイト（99.93%）削減した。旧版の「約11 MB」は `48,000 × 60 × 4` からの試算で、表の 11,520,000 バイトは実際に生成されたバッファで観測した値。処理時間の中央値は初回が29.9%、ウォームアップ後が15.2%短縮した。ウォームアップ後の観測範囲は重なるものの、反復で一貫した悪化は見られず、出力もビット一致したため採用した。

### 退行確認

- 固定 seed の左右非対称音声、空・無音、符号付きゼロ・NaN、桁落ちと非正規化数、末尾の不完全窓、左右の長さが異なる入力で比較した。24・44.1・48 kHz と既定および明示閾値の組み合わせで、テスト独自の旧平均をモノラル経路に渡し、`shapes` 全体と `openings` の Float64 ビット列が一致した。
- 既存ゴールデンと新設テストを候補適用前と適用後に確認した。指定の `node --test tests/avatar-core-perf.test.cjs tests/avatar-core-perf2.test.cjs tests/avatar-player-perf.test.cjs` は両方で9件成功した。描画順、口画像の解決順と素材未準備時のフォールバックも既存テストで確認した。
- `node --test tests/*.test.cjs` は189件成功した。一時領域から読み込んだ候補で中間の Float32 丸めを省くと、24 kHz の非正規化数ケースで `openings` のビット比較が失敗した。
- アプリ側のコミット指定に従い、テスト・実装・文書は作業コピーの差分として引き渡す。

### 残存課題と未検証の事項

- 3チャンネル以上と Float32Array 以外を含む入力は既存の平均経路を使う。今回の計測条件と最適化の対象を Float32Array のステレオに絞った。
- ピークメモリや GC の影響、他の入力条件での処理時間は未計測。今回は平均用の実確保量と48 kHz・60秒の処理時間を直接比較した。
- Windows 実機での起動、OBS のブラウザソース（CEF）での96fps描画とコマ落ち、Speech.cpp の実音声での処理時間と口パク・身ぶりの同期は未検証。この環境では合成音声の Node.js テストと計測を実行した。

## 第5便D mouthTrack のピークメモリと GC

第4便Dでステレオ平均用の配列を 11,520,000 → 7,680 バイトに削減した `mouthTrack` について、呼び出し前後のメモリと呼び出し中の GC を独立プロセスで測った。入力長に比例する一時確保を列挙した結果、1 MB 以上のものが2つ残っていた。1つ目は3チャンネル以上や通常の配列を入力したときの平均用 Float32Array（11.52 MB）。2つ目は本体が最適化される前に、RMS のサンプルループで生じる途中値（数値）のヒープ割り当てで、1回あたり約 20〜30 MB の短命なオブジェクトになる。どちらも出力をビット単位で保ったまま削減した。

### 環境と計測コマンド

- Linux 6.18（WSL2）、28 論理 CPU、Node.js v22.21.0。計測中は他の作業者のプロセスが並行して動いており、ロードアベレージは約 24 だった。処理時間は CPU 6 に固定して測ったが、ノイズが大きい。
- 入力：`bench/avatar_core.bench.cjs` の `speechChannels(48000, 60, 2)`（固定 seed=1 の合成音声、2,880,000 サンプル、1,440 コマ）。`stereo` は `[left, right]`、`mono` は `[left]`、`3ch` は `[left, right, left]`（汎用平均経路）。
- 改善前の実装は `git show 4b9ebf7:web/avatar-core.js > /tmp/s5d/before-avatar-core.js` で作り、改善後は作業コピーの `web/avatar-core.js` を使った。
- `/tmp/s5d/measure.cjs <repo> <avatar-core.js> <stereo|mono|3ch> <short|full>` を `node --expose-gc` の独立プロセスとして、1回につき1つずつ実行する。`short` は同じ形の1秒入力で1回温めてから測る（JIT 最適化前の区間を含み、アプリで最初の発話に近い）。`full` は同じ60秒入力で3回温めてから測る（定常状態）。`global.gc()` を2回実行してから `PerformanceObserver({entryTypes: ['gc']})` を開始する。`mouthTrack` を1回呼び、直前と直後の `process.memoryUsage()`（heapUsed・arrayBuffers・external・rss）を取得する。`startTime` が呼び出し区間内にある GC の回数と合計時間を数え、200 ms 待ってから観測を終える。観測が機能することは、呼び出し直後に `global.gc()` を挟む確認モード（`FORCE_GC=1`）で確かめた。
- 呼び出し中のピークは途中で読めないため、arrayBuffers の増分（解放前の Float32Array）と GC の回数を代わりの指標にした。heapUsed の増分には、GC で回収されずに残った短命なオブジェクトが含まれるので、ピークの指標としては使えない（GC が減ると増分は増えうる）。
- 改善前と改善後は、試行ごとに順番を入れ替えて交互に、各条件7回ずつ測った。

```bash
git show 4b9ebf7:web/avatar-core.js > /tmp/s5d/before-avatar-core.js
bash /tmp/s5d/run.sh "$PWD" /tmp/s5d/result.jsonl 7   # short/full × stereo/mono/3ch × 改善前/改善後、各7回（交互）
python3 /tmp/s5d/summ.py /tmp/s5d/result.jsonl          # 中央値（最小〜最大）
# run.sh の1回分: taskset -c 6 node --expose-gc /tmp/s5d/measure.cjs "$repo" <avatar-core.js> <mode> <short|full>
# 割り当ての内訳: node --expose-gc --trace-gc /tmp/s5d/measure.cjs "$repo" /tmp/s5d/before-avatar-core.js mono full
```

### 改善前

各7回の中央値（最小〜最大）。単位はバイト、回、ms。rss は呼び出し直後の値。

| 入力 | 温め | heapUsed 増分 | arrayBuffers 増分 | rss | GC 回数 | GC 時間 | 処理時間 |
|---|---|---:|---:|---:|---:|---:|---:|
| ステレオ | short | 772,696（281,064〜1,007,392） | 7,680 | 79,298,560（78,893,056〜80,580,608） | 7（2〜11） | 1.079（0.261〜3.849） | 46.179（43.384〜53.066） |
| モノラル | short | 513,472（342,608〜888,800） | 0 | 79,163,392（78,848,000〜80,228,352） | 4（4〜7） | 2.543（0.498〜4.123） | 29.243（27.758〜33.109） |
| 3ch | short | 770,048（510,240〜1,061,560） | 11,520,000 | 91,062,272（90,918,912〜91,586,560） | 6（5〜13） | 1.002（0.373〜2.687） | 38.123（31.934〜40.400） |
| ステレオ | full | 731,496（316,952〜1,112,960） | 7,680 | 80,044,032（79,425,536〜80,920,576） | 20（3〜44） | 0.931（0.291〜11.192） | 37.317（29.485〜49.809） |
| モノラル | full | 817,344（155,480〜878,312） | 0 | 80,191,488（79,462,400〜81,743,872） | 19（18〜46） | 0.866（0.726〜6.253） | 26.683（25.766〜35.400） |
| 3ch | full | 504,120（195,336〜737,360） | 11,520,000 | 94,437,376（94,162,944〜96,542,720） | 24（12〜47） | 1.343（0.797〜5.956） | 47.119（42.675〜58.529） |

GC はすべて minor GC（Scavenge）だった。`--trace-gc` で見ると、1回の Scavenge で約 1.0 MB（4.8 → 3.8 MB）が回収されていた。定常状態（full）でも1回の呼び出しで 20 回前後起きていたので、約 20〜30 MB の短命なオブジェクトを割り当てていたことになる。HeapProfiler のサンプリングで見たコマ単位の配列などは 1 回あたり約 0.8 MB だけだった。そのため、残りは `--trace-opt --trace-deopt` で確認した `mouthTrack` の脱最適化（1回の計測で4回）と関係があると考えられる。最適化されていない区間では、RMS ループの `sum` がサンプルごとにヒープ上の数値として作られる。

### 改善後

同じ条件・同じ手順で測った各7回の中央値（最小〜最大）。

| 入力 | 温め | heapUsed 増分 | arrayBuffers 増分 | rss | GC 回数 | GC 時間 | 処理時間 |
|---|---|---:|---:|---:|---:|---:|---:|
| ステレオ | short | 433,456（263,320〜828,856） | 7,680 | 79,663,104（79,503,360〜80,551,936） | 1（1〜7） | 0.477（0.179〜1.694） | 37.650（35.169〜46.629） |
| モノラル | short | 658,968（657,608〜959,088） | 0 | 79,986,688（79,540,224〜80,674,816） | 2（2〜2） | 0.302（0.239〜1.291） | 26.044（24.815〜29.686） |
| 3ch | short | 885,016（184,408〜885,736） | 7,680 | 79,527,936（79,200,256〜80,896,000） | 1（1〜3） | 0.132（0.112〜1.169） | 38.940（37.781〜42.918） |
| ステレオ | full | 448,632（324,664〜879,136） | 7,680 | 79,720,448（79,269,888〜81,031,168） | 7（1〜12） | 1.117（0.323〜3.866） | 31.695（24.695〜42.244） |
| モノラル | full | 1,027,792（146,728〜1,068,776） | 0 | 80,052,224（79,376,384〜80,838,656） | 0（0〜1） | 0（0〜1.635） | 20.135（17.644〜23.173） |
| 3ch | full | 738,248（405,976〜1,068,592） | 7,680 | 79,892,480（79,106,048〜81,104,896） | 1（0〜9） | 0.396（0〜2.929） | 47.100（43.767〜59.983） |

### 一時確保の一覧

48 kHz・60秒で、L = 2,880,000 サンプル、N = 1,440 コマ（24 コマ/秒）の場合。配列要素は Node.js の既定（ポインタ圧縮なし）の8バイトで計算した。

| 確保 | 箇所 | 比例 | サイズ（48k・60秒） | 改善後 |
|---|---|---|---:|---|
| 平均用 `new Float32Array(length)` | `mouthTrack`（3チャンネル以上・Float32Array 以外の入力） | L | 11,520,000 | 削除（その場で混合） |
| RMS ループの途中値（ヒープ上の数値） | `mouthTrack` の未最適化区間 | L | 実測で約 20〜30 MB の短命なオブジェクト（GC 1回あたり約 1 MB） | コマ単位の小さな関数に分けて解消 |
| `mixedWindow` `new Float32Array(min(L, 1920))` | 母音判定の窓（ステレオ・汎用経路） | 定数 | 7,680 | 維持（汎用経路でも再利用） |
| `subarray`（ビューのみ、コピーなし） | 母音判定の窓（モノラル） | 開いたコマ数 | 1件あたり 100 バイト前後 | 維持 |
| `db`（push） | `mouthTrack` | N | 11,520（伸長で最大約1.5倍） | 維持 |
| `db.map`（状態）、`closeWideValleys` の `slice`、`found.map`（状態） | `mouthOpenings` | N | 各 11,520 | 維持 |
| `shapes`（map）、`openings`（map） | `mouthTrack` | N | 各 11,520 | 維持 |
| `smoothShapes`・`settleSmallMouths` の `slice`、`smoothOpenings` の `map` | 平滑化 | N | 各 11,520（後の2つは戻り値） | 維持 |
| `valleys`・`chosen` | `closeWideValleys` | 開いた区間ごと（小） | 数百バイト以下 | 維持 |
| `lpcY` `Float64Array(n)` | `envelope`（モジュール内で再利用） | 窓長 | 3,840（480 要素、初回のみ） | 維持 |
| `bandCos`・`bandSin` | `bandTables`（rate が変わったときのみ） | 定数 | 各 1,760 | 維持 |

コマ単位の配列は合計で約 0.1 MB（9本 × 11,520 バイト）。うち2本は戻り値で、どれも 1 MB 未満なので対象外とした。

### 施策ごとの効果

1. **汎用平均経路の配列を廃止**（3チャンネル以上・通常の配列・Float32Array と配列の混在）。旧平均と同じく、+0 から元のチャンネル順に `data[j]/channels.length` を足し、そのたびに `Math.fround` で丸めた値を、RMS と母音窓で必要なときにその場で求める。母音窓は第4便Dの `mixedWindow`（最大 7,680 バイト）を共用する。3ch では arrayBuffers の増分が 11,520,000 → 7,680 バイト（99.93% 減）、呼び出し直後の rss の中央値が short で 91.06 → 79.53 MB、full で 94.44 → 79.89 MB に下がった。処理時間は short が 38.1 → 38.9 ms、full が 47.1 → 47.1 ms で、ノイズの範囲内だった（同じサンプルを RMS と母音窓で2回混合するが、母音窓は開いたコマの 40 ms だけ）。
2. **RMS の二乗和をコマ単位の小さな関数に分離**（`monoEnergy`・`stereoEnergy`・`mixedEnergy`）。加算の順序と式は元のループと同じ。小さな関数はすぐに最適化され、`mouthTrack` 本体が最適化前や脱最適化の後でも、サンプルごとの途中値をヒープに作らない。呼び出し中の GC 回数の中央値は次のとおり減った。short：ステレオ 7 → 1、モノラル 4 → 2、3ch 6 → 1。full：ステレオ 20 → 7、モノラル 19 → 0、3ch 24 → 1。処理時間の中央値はステレオ 46.2 → 37.7 ms（short）・37.3 → 31.7 ms（full）、モノラル 29.2 → 26.0 ms（short）・26.7 → 20.1 ms（full）で、悪化はなかった。ただし計測中は負荷が高く、観測範囲が重なっているので、処理時間の短縮幅は参考値とする。
3. heapUsed の増分は GC が減ったぶん未回収のオブジェクトが残るため、改善前後で大小が揃わない（例：モノラル full では 817,344 → 1,027,792）。ピークの比較には使わず、どちらも約 0.15〜1.1 MB の範囲だった。

### 退行チェック

- 先に `tests/avatar-core-perf2.test.cjs` へ「mouthTrack の汎用平均経路は 48k/44.1k・端数長・3チャンネル・配列入力で旧平均とビット一致する」を追加し、改善前の実装（4b9ebf7）で成功することを確かめた。入力は 48 kHz・7.3 秒と 44.1 kHz・5.017 秒（どちらもコマ境界が端数になる長さ）で、seed=523 の非対称ステレオ、-0・NaN を含むチャンネル、3チャンネル、4チャンネル（1本は短い）、空のチャンネルを含む3チャンネル、配列のモノラル・ステレオ、Float32Array と配列の混在を使った。既定閾値と -50 の両方について、`shapes` の全コマと `openings` の全コマを `Object.is` で、テスト内で旧平均を作ってモノラル経路に渡した出力と比べた。さらに、モノラル・ステレオ・3ch・配列ステレオの出力（`shapes` と `openings` の Float64 ビット列）の SHA-256 を、改善前の実装で記録した値に固定した。
- 既存ゴールデン `tests/fixtures/avatar-core-perf-golden.json`（24k/48k、モノラル・ステレオ、3秒・10秒の `mouthTrack`・`mouthShapes`）と、第4便Dのモノラル・ステレオのビット一致テストは、変更せずに成功した。fixtures と既存の期待値は変えていない。
- `node --test tests/avatar-core-perf.test.cjs tests/avatar-core-perf2.test.cjs` は6件成功、`node --test tests/*.test.cjs` は195件成功した。
- アプリによる取り込みでコミットは集約されるため、「test: 先行」と「refactor: 削減」は別コミットにしていない。テストを先に追加し、改善前の実装で成功することを確かめてから実装を変えた順序は、上記のとおり作業中に確認した。

### 残存課題と未実施理由

- コマ単位の配列（各 11,520 バイト、計約 0.1 MB）は 1 MB 未満なので、まとめたり型付き配列にしたりはしていない。戻り値の形（文字列配列と数値配列）を変える必要があり、効果に見合わない。
- ステレオの定常状態（full）では、GC が中央値で7回（1〜12）残る。HeapProfiler で見たコマ単位の割り当て（約 0.8 MB）と JIT 由来のもので、入力長に比例する大きな一時確保は見つからなかった。
- 汎用経路は、同じサンプルの混合を RMS と母音窓で2回計算する。この経路はアプリ（`web/avatar-player.js` は `AudioBuffer.getChannelData` の Float32Array を渡す）で3チャンネル以上の音声を受け取ったときだけ使われるので、処理時間の最適化は見送った。
- 計測中のマシン負荷が高く（ロードアベレージ約 24）、処理時間の絶対値は第4便Dの表（モノラル定常で約 13 ms）より大きい。改善前後を交互に測って比べたが、静かな環境での再計測はしていない。

### Windows 実機・ブラウザで未検証の事項

- Chromium／OBS のブラウザソース（CEF）での V8 の最適化の時期と GC の挙動（若い世代の大きさは Node.js と異なりうる）。描画中に Scavenge が減ったことでコマ落ちが減るかどうか。
- Windows 実機での `AudioBuffer` の実チャンネル数（Speech.cpp の音声はモノラルを想定）と、多チャンネル音声での口パクの同期。
- 実音声（Speech.cpp）での処理時間とメモリ。この環境では合成音声の Node.js 計測とテストだけを実行した。
