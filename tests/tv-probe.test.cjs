'use strict';
// 止まりの切り分けスイッチ（URL の ?probe=crt,size,shadow,rvfc,tick）の確認。
// スイッチを付けたときだけ切り分け用の設定が働くことを見る。
// ブラウザ・GPU・素材は使わず、テレビのページのコードを node の vm とスタブで動かす。

const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const b=require('../bench/tv.bench.cjs');
const {read,TV_HTML,crtHarness,tvScenario,extractFunction}=b;

// ---- HTML：?probe の読み取りと影の切り分け（applyProbe） ----
function probeContext(search){
 const classes=[];
 const sandbox=vm.createContext({
   URLSearchParams,
   location:{search},
   document:{documentElement:{classList:{add(name){classes.push(name);}}}},
 });
 // ブラウザと同じく window は globalThis。
 sandbox.window=sandbox;
 // ページの先頭で走る2文（一覧の読み取りと applyProbe の定義・呼び出し）を、HTML からそのまま動かす。
 const html=read(TV_HTML);
 vm.runInContext(html.match(/window\.AITuberProbe=new Set\([^\n]*/)[0],sandbox);
 vm.runInContext(extractFunction(html,'applyProbe')+'applyProbe();',sandbox);
 return {ctx:sandbox,classes};
}

test('?probe の一覧：カンマ区切りで読み、空白は捨てる（指定なしは空）',()=>{
 assert.deepEqual([...probeContext('').ctx.AITuberProbe],[]);
 assert.deepEqual([...probeContext('?probe=crt').ctx.AITuberProbe],['crt']);
 assert.deepEqual([...probeContext('?preview=1&probe=crt, shadow ,rvfc').ctx.AITuberProbe],['crt','shadow','rvfc']);
});

test('shadow：影を外すクラスは、指定したときだけ付く',()=>{
 assert.deepEqual(probeContext('?preview=1').classes,[]);
 assert.deepEqual(probeContext('?probe=shadow').classes,['probe-noshadow']);
 assert.deepEqual(probeContext('?probe=crt,shadow').classes,['probe-noshadow']);
});

test('shadow：画面全体の影（.tv と枠）を消す CSS がある',()=>{
 const html=read(TV_HTML);
 assert.match(html,/\.probe-noshadow \.tv\{filter:none\}/);
 assert.match(html,/\.probe-noshadow \.tv-frame\{filter:none!important\}/);
});

// ---- HTML：?probe=crt（ブラウン管のシェーダー） ----
const textureReads=source=>(source.match(/texture2D\(/g)||[]).length;

test('crt：指定がなければ本番のシェーダー（湾曲・ぼかし・グレイン）をコンパイルする',()=>{
 const c=crtHarness({mode:'video'});
 assert.equal(c.shaders.length,2);
 const frag=c.shaders[1];
 assert.match(frag,/float curvature/);
 assert.match(frag,/float grainStep/);
 assert.equal(textureReads(frag),9);
 assert.match(frag,/if\(videoWeight>0\.0\)\s*\{[^}]*texture2D/);
 assert.match(frag,/if\(blurWidth>0\.0\)\s*\{[^}]*texture2D/);
 assert.match(frag,/if\(grain>0\.0\)\s*\{[^}]*hash\(/);
});

test('crt：指定すると、効果なしで1回だけ色を読むシェーダーになる（転送と描画は続く）',()=>{
 const c=crtHarness({mode:'video',probe:['crt']});
 const frag=c.shaders[1];
 assert.doesNotMatch(frag,/curvature/);
 assert.equal(textureReads(frag),1);
 c.frame(10);
 assert.equal(c.counts.draw,10);
 assert.equal(c.counts.texImage,11);
});

test('crt：指定しても、読み込み前・切り替えの描画の進み方は変わらない',()=>{
 const plain=crtHarness({mode:'video',probe:['crt']});
 const normal=crtHarness({mode:'video'});
 assert.equal(plain.shaders[0],normal.shaders[0]);
 for(const f of [1,2,3,5,8]){plain.frame(f);normal.frame(f);}
 assert.deepEqual(plain.canvas.width,normal.canvas.width);
 assert.deepEqual(plain.uploads.length,normal.uploads.length);
});

// ---- HTML：?probe=rvfc（ページの動画の表示の知らせ） ----
test('rvfc：指定がなければ、動画の表示の知らせ（rVFC）を付ける',()=>{
 const c=crtHarness({mode:'video',videoFps:60,videoFrameCallback:true});
 c.frame(2);
 assert.equal(c.idle.pendingFrameCallbacks().length,1);
});

test('rvfc：指定すると、rVFC を付けず currentTime でコマを進める',()=>{
 const c=crtHarness({mode:'video',videoFps:60,videoFrameCallback:true,probe:['rvfc']});
 c.frame(20);
 assert.equal(c.idle.pendingFrameCallbacks().length,0);
 // コマが変わったときだけ転送する（従来の非対応端末と同じ道）。
 assert.ok(c.uploads.length>=2,`転送が ${c.uploads.length} 回`);
 assert.equal(c.counts.draw,20);
});

// ---- tv-controller.js：?probe=tick（25ミリ秒ごとの表示系） ----
// プレビューのTVは、25ミリ秒ごとに状態の文（status）を読む。間引くと読み出しが減る。
test('tick：指定がなければ 25ミリ秒ごとに表示系（updateReady）を動かす',async()=>{
 const h=await tvScenario('preview',{steps:400});
 assert.ok(h.dom.reads>=400,`読み出しが ${h.dom.reads} 回`);
});

test('tick：指定すると、表示系の動きが減る（送信と再生の判断は残る）',async()=>{
 const plain=await tvScenario('preview',{steps:400});
 const thin=await tvScenario('preview',{steps:400,probe:['tick']});
 assert.ok(thin.dom.reads*2<plain.dom.reads,`${thin.dom.reads} 回 < ${plain.dom.reads} 回 / 2`);
 assert.deepEqual(thin.sends.filter(e=>e.type==='ping').length,plain.sends.filter(e=>e.type==='ping').length);
});

// ---- HTML：?probe=size（画面の描画の解像度） ----
test('size：指定がなければ、画面の描画は devicePixelRatio の2倍までを使う（従来どおり）',()=>{
 const c=crtHarness({mode:'video',dpr:2});
 c.frame(2);
 assert.deepEqual([c.canvas.width,c.canvas.height],[1600,1200]);
 assert.deepEqual(c.uniformState.get('#viewport'),[1600,1200]);
});

test('size：指定すると、描画の解像度を1倍に固定する（テクスチャの転送は同じ）',()=>{
 const plain=crtHarness({mode:'video',dpr:2});
 const small=crtHarness({mode:'video',dpr:2,probe:['size']});
 plain.frame(10);small.frame(10);
 assert.deepEqual([small.canvas.width,small.canvas.height],[800,600]);
 assert.deepEqual(small.uniformState.get('#viewport'),[800,600]);
 assert.deepEqual(small.uniformState.get('resolution'),[800,600]);
 // 映像の転送は従来どおり（塗る画素の数だけが減る）。
 assert.equal(small.uploads.length,plain.uploads.length);
});

// ---- avatar-player.js：?probe=rvfc（体の映像の表示コマの見張り） ----
// 本番の avatar-player.js を、素材を使わずに手で組んだ1本の動画で動かす（描画の道は本番と同じ）。
function playerHarness(probe,unsupported=false){
 const draws=[];
 const requests=[],callbacks=new Map(),events=[];
 let now=0,reads=0,closes=0,shown=0;
 const canvas2d={globalAlpha:1,globalCompositeOperation:'source-over',
   drawImage(source){draws.push(source);},setTransform(){},clearRect(){},translate(){},rotate(){},scale(){},fillRect(){},
   createRadialGradient:()=>({addColorStop(){}})};
 const makeCanvas=()=>({width:64,height:64,getContext:()=>canvas2d});
 const element={currentTime:0,readyState:4,seeking:false,paused:false,playbackRate:1,
   play(){element.paused=false;return Promise.resolve();},
   pause(){element.paused=true;},
   requestVideoFrameCallback(fn){requests.push(fn);callbacks.set(requests.length,fn);return requests.length;},
   cancelVideoFrameCallback(id){callbacks.delete(id);},
   getVideoPlaybackQuality:()=>({droppedVideoFrames:0,totalVideoFrames:0})};
 const ctx=vm.createContext({
   console:{warn(){},error(){}},Math,Number,Object,Array,Float64Array,WeakMap,Map,Set,JSON,String,Error,Promise,Date,
   performance:{now:()=>now},setTimeout:()=>1,window:{},document:{createElement:type=>{if(type!=='canvas')throw new Error(type);return makeCanvas();}},
   VideoFrame:unsupported?undefined:class{constructor(){reads++;this.timestamp=shown*1e6;}close(){closes++;}},
   AITuberProbe:probe?new Set(probe):undefined,
 });
 vm.runInContext(read('web/avatar-core.js'),ctx,{filename:'avatar-core.js'});
 vm.runInContext(read('web/avatar-player.js'),ctx,{filename:'avatar-player.js'});
 const player=ctx.window.AITuberAvatarPlayer;
 player.listen((kind,fields)=>events.push({kind,...fields}));
 const clip={from:'neutral',to:'smile',duration:1,file:'a.mp4',fps:24,in:0,
   frames:[[0,0,0,1],[0,0,0,1],[0,0,0,1]],elements:[element]};
 const character={manifest:{size:{width:64,height:64}},canvas:makeCanvas(),
   video:{graph:{clips:[clip],home:'neutral',keyframes:{neutral:['neutral'],smile:['smile']},mouths:{closed:'c.png'}},
     mouths:{closed:{width:4,height:4}},tags:{},rest:0,active:element,loaded:[0]}};
 const state={clip:0,slot:0,time:0,hold:false,rate:1,homing:false,homeDone:false,
   plan:[{clip:0,start:0,end:1,offset:0,hold:false,rate:1,slot:0}],at:0,
   opening:1,mouth:'closed',previousMouth:'closed',mouthMix:1,jaw:0,breath:0};
 return {draws,canvas2d,element,player,character,state,requests,events,callbacks,
   advance(ms){now=ms;},decoded(time){shown=time;},get reads(){return reads;},get closes(){return closes;},
   present(mediaTime){
     assert.equal(callbacks.size,1);
     const [[id,callback]]=callbacks;callbacks.delete(id);callback(now,{mediaTime});
   },
   render(ms,current){now=ms;element.currentTime=state.time=current;return player.render(character,state);},
 };
}

test('rvfc（avatar-player）：指定がなければ、映している動画に rVFC を付ける',()=>{
 const h=playerHarness();
 h.player.render(h.character,h.state);
 assert.equal(h.requests.length,1);
});

test('rvfc（avatar-player）：次の描画まで再予約せず、非対応環境では毎コマ mediaTime を使う',()=>{
 const h=playerHarness(null,true);
 h.render(0,0);
 for(let f=1;f<=96;f++){
   h.advance(f/96*1000);h.present(f/96);
   assert.equal(h.requests.length,f);
   h.render(f/96*1000,f/96+.002);
   assert.equal(h.character.video.poseTime,f/96);
   assert.equal(h.callbacks.size,1);
 }
 assert.equal(h.reads,0);
 const [late]=h.callbacks.values();
 h.element.seeking=true;
 h.render(1010,1.012);
 assert.equal(h.callbacks.size,0);
 late(1010,{mediaTime:2});
 assert.equal(h.character.video.frameWatch,null);
});

test('rvfc（avatar-player）：通知停止時も実コマを使い、frameLag は通知の時刻で記録する',()=>{
 const h=playerHarness();
 h.render(0,0);h.present(0);
 h.decoded(.05);
 h.render(210,.21);
 h.decoded(.07);
 h.render(220,.22);
 assert.equal(h.character.video.poseTime,.07);
 assert.equal(h.reads,3);
 assert.deepEqual(h.events.map(({kind,mediaTime,stalled})=>({kind,mediaTime,stalled})),[{kind:'frameLag',mediaTime:0,stalled:true}]);
 h.render(270,.27);
 assert.equal(h.character.video.poseTime,.07);
 assert.equal(h.closes,4);
 h.present(.27);h.decoded(.27);h.render(280,.28);
 assert.equal(h.character.video.poseTime,.27);
 assert.equal(h.reads,5);
 assert.equal(h.closes,5);
});

test('rvfc（avatar-player）：指定すると、rVFC を付けずに同じ絵を描く',()=>{
 const h=playerHarness(['rvfc']);
 const canvas=h.player.render(h.character,h.state);
 assert.equal(h.requests.length,0);
 assert.equal(canvas,h.character.canvas);
 // 見張り（frameWatch）を作らない＝表示コマの知らせを取りに行かない。
 assert.equal(h.character.video.frameWatch,undefined);
});

test('通知が古くても体と口・あご・胸は同じ実コマ、重複時は再利用して解放',()=>{
 const h=playerHarness(),v=h.character.video,clip=v.graph.clips[0];
 clip.fps=20;
 clip.frames=[[0,0,0,1],[10,20,0,2],[20,40,0,3]];
 clip.face={chin:'090',chest:'900'};
 h.render(0,0);h.present(0);
 h.decoded(.05);h.render(51,.051);
 const body=h.draws.filter(x=>x.timestamp!=null);
 assert.deepEqual(body.map(x=>x.timestamp),[0,50000]);
 assert.equal(v.poseTime,.05);
 assert.equal(v.framePose.x,10);
 assert.deepEqual([...v.frameMatrix],[2,0,0,2,10.5,20.5]);
 assert.equal(v.frameWeights.chin,1);
 assert.equal(v.frameWeights.chest,0);
 h.render(60,.06);
 assert.equal(h.draws.filter(x=>x.timestamp!=null).length,2);
 assert.equal(h.closes,3);
 h.decoded(.1);
 h.canvas2d.drawImage=()=>{throw new Error('Draw failed');};
 assert.throws(()=>h.render(100,.1),/Draw failed/);
 assert.equal(h.closes,4);
});
