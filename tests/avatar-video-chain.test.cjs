'use strict';
// 「drift>0.5秒でseek → seek中に描画が止まる（stall） → seekが済んだ時点でまた約0.5秒遅れていて次のseek」の連鎖
// （.runtime/video-diagnostics.jsonl で 待機→考える.mp4・強調→笑顔.mp4・待機→説明.mp4 に出ていた形）を、
// bench の harness とスタブの動画要素で再現し、断てていることを確かめる。

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {harness,manifestUrl}=require('../bench/avatar_player.bench.cjs');
const core=require('../web/avatar-core.js');

// スタブの動画要素の性質。
// SEEK_COST: currentTime を代入してから seeking=false になるまでの秒数（キーフレームからの復号）。
// DECODE: 復号が実時間に対して進める最大の速さ。速さの補正（playbackRate>1）を頼んでもこれより速くは進まない
//   （96fpsの動画で復号が追いつかない端末。診断記録では seek 後も遅れが縮まらず、約1秒後にまた 0.50〜0.51 秒で seek している）。
const SEEK_COST=.45,DECODE=.95,STEP=1/96,FILE='待機→説明.mp4';

// 単一クリップの予定で、予定時刻を 1/96 秒刻みで進めながら render を呼ぶ。最初に drift を与え、その後 seconds 秒ぶんの seek の記録を返す。
// freeze: 最初の seek が済んだ後、この秒数だけコマが進まない（seek を終えても次のコマが出てこない。診断記録の 待機→意気込み.mp4）。
async function run({drift=.6,seconds=3,stub=true,decode=DECODE,freeze=0,extra={}}={}){
 const h=harness(),events=[];
 h.player.listen((type,event,at)=>events.push({type,...event,at:(at-1700000000000)/1000}));
 const character=await h.player.load(manifestUrl);
 const graph=character.video.graph,index=graph.clips.findIndex(c=>c.file===FILE),clip=graph.clips[index];
 const plan=[{clip:index,slot:0,offset:0,start:0,end:clip.duration}];
 const base={clip:index,slot:0,plan,hold:false,rate:1,mouth:'closed',previousMouth:'closed',mouthMix:1,opening:0,jaw:0,breath:0,...extra};
 let now=0;
 h.advance(0);
 h.player.render(character,{...base,time:0,at:0});
 const element=clip.elements[0];
 // テスト側で要素をラップし、seeking と currentTime を偽時計で動かす。
 let position=element.currentTime,seeking=false,target=0,seekEnd=0,last=0,frozen=false,freezeUntil=0;
 if(stub){
   Object.defineProperty(element,'seeking',{get:()=>seeking});
   Object.defineProperty(element,'currentTime',{
     get:()=>seeking?target:position,
     set(value){target=value;seeking=true;seekEnd=now+SEEK_COST;},
   });
   // コマが出てこない間は、今のコマしかない（readyState 1。診断記録の ready:1）。
   Object.defineProperty(element,'readyState',{get:()=>now<freezeUntil?1:2});
 }
 const tick=t=>{
   now=t;h.advance(t*1000);
   if(!stub)return;
   if(seeking&&now>=seekEnd-1e-9){
     seeking=false;position=target;
     if(freeze&&!frozen){frozen=true;freezeUntil=now+freeze;}
   }
   else if(!seeking&&!element.paused&&now>=freezeUntil)position+=(now-last)*Math.min(element.playbackRate,decode);
   last=now;
 };
 const steps=Math.round((seconds+SEEK_COST+.1)/STEP),times=[];
 for(let i=1;i<=steps;i++){
   const t=i*STEP;tick(t);
   if(!stub&&!element.paused)element.currentTime+=STEP*element.playbackRate;
   const time=Math.min(t+drift,clip.duration);
   h.player.render(character,{...base,time,at:time});
   times.push({t,current:element.currentTime,time});
 }
 const seeks=events.filter(e=>e.type==='seek');
 return {seeks,element,times,clip};
}

test('再現: drift 0.6秒の seek の後、3秒の間に drift 起因の seek が続かない（連鎖しない）',async()=>{
 const {seeks}=await run();
 assert.ok(seeks.length>=1,'最初の drift で seek する');
 assert.ok(Math.abs(seeks[0].seconds-.6)<.02);
 // 最初の seek（与えた drift によるもの）の後に続いた seek。修正前は約1.3秒ごとに 0.5秒強で seek し続けていた。
 const chained=seeks.slice(1);
 assert.ok(chained.length<=1,`drift 起因の seek が続いた: ${JSON.stringify(seeks.map(s=>[s.seconds,s.planned,s.current]))}`);
});

test('再現: seek を終えても次のコマが出てこない間に、同じくらいの遅れで seek を繰り返さない（冷却は seek を出した時から数える）',async()=>{
 const {seeks}=await run({drift:.6,seconds:2,decode:9,freeze:.9});
 assert.ok(seeks.length>=1);
 // 最初の seek から1秒以内の、遅れ 2×VIDEO_SEEK（1秒）以下の seek。修正前は seek の所要時間ごとに 0.5秒強で繰り返していた。
 const again=seeks.slice(1).filter(s=>s.at-seeks[0].at<1-1e-6&&s.seconds<=1);
 assert.deepEqual(again,[],`続けて seek した: ${JSON.stringify(seeks.map(s=>[s.seconds,+s.at.toFixed(3)]))}`);
});

test('回帰: ずれが小さい（<0.5秒）普通の再生では seek せず、速さの補正だけで追う',async()=>{
 const {seeks,element}=await run({drift:.3,decode:9});
 assert.deepEqual(seeks,[]);
 assert.ok(Math.abs(element.playbackRate-1)<.3);
 // seek しない要素（代入が即座に反映される素の要素）でも同じ。
 const plain=await run({drift:.3,stub:false});
 assert.deepEqual(plain.seeks,[]);
});

test('回帰: 止めている間（hold）は従来どおり予定の位置へ合わせ、seek の記録はしない',async()=>{
 const {seeks,element,times}=await run({drift:.6,stub:false,extra:{hold:true}});
 assert.deepEqual(seeks,[]);
 assert.ok(element.paused);
 const last=times[times.length-1];
 assert.ok(Math.abs(last.current-last.time)<=.03);
});

test('回帰: 戻りの区間（homing）で遅れているときは飛ばない',async()=>{
 const {seeks}=await run({drift:.6,extra:{homing:true}});
 assert.deepEqual(seeks,[]);
});

test('回帰: 使う範囲より前の止まったコマ（skips）にいるなら、ずれが小さくてもその位置へ飛ぶ（先読みも待ちもしない）',async()=>{
 const h=harness();
 const character=await h.player.load(manifestUrl);
 const graph=character.video.graph,index=graph.clips.findIndex(c=>c.in!==undefined&&c.in>.2);
 assert.ok(index>=0);
 const clip=graph.clips[index],plan=[{clip:index,slot:0,offset:clip.in,start:0,end:clip.duration}];
 const base={clip:index,slot:0,plan,hold:false,rate:1,mouth:'closed',previousMouth:'closed',mouthMix:1,opening:0,jaw:0,breath:0};
 h.player.render(character,{...base,time:0,at:0});
 const element=clip.elements[0];
 element.currentTime=0;
 h.advance(10);
 h.player.render(character,{...base,time:clip.in,at:clip.in});
 assert.equal(element.currentTime,clip.in);
});

test('videoSeekPlan: 飛ぶかどうかと飛び先（単体）',()=>{
 const {videoSeekPlan}=core;
 assert.equal(typeof videoSeekPlan,'function');
 const limit=.5,cooldown=1,clip={duration:4,out:3.5};
 const plan=(drift,o={})=>videoSeekPlan(drift,{homing:false,skips:false,time:2,clip,cost:null,since:null,...o},limit,cooldown);
 // 小さいずれは飛ばない。
 assert.equal(plan(.3),null);
 // 大きいずれ：未計測なら先読みなし。
 assert.deepEqual(plan(.6),{time:2,drift:true});
 // 直近の所要時間だけ先へ飛ぶ。[0, limit] に収める。
 assert.deepEqual(plan(.6,{cost:.3}),{time:2.3,drift:true});
 assert.deepEqual(plan(.6,{cost:2}),{time:2.5,drift:true});
 assert.deepEqual(plan(-.6,{cost:-1}),{time:2,drift:true});
 // 飛び先は out（なければ duration）を超えない。
 assert.deepEqual(plan(.6,{time:3.4,cost:.4}),{time:3.5,drift:true});
 assert.deepEqual(videoSeekPlan(.6,{homing:false,skips:false,time:3.8,clip:{duration:4},cost:.4,since:null},limit,cooldown),{time:4,drift:true});
 // drift 起因の seek を終えてから cooldown 秒は、|drift|<=2*limit なら飛ばない。
 assert.equal(plan(.6,{since:.5}),null);
 assert.equal(plan(1,{since:.5}),null);
 assert.deepEqual(plan(1.1,{since:.5,cost:.2}),{time:2.2,drift:true});
 assert.deepEqual(plan(.6,{since:1}),{time:2,drift:true});
 // 戻りの区間で遅れているときは飛ばない（従来どおり）。
 assert.equal(plan(.6,{homing:true}),null);
 assert.deepEqual(plan(-.6,{homing:true}),{time:2,drift:true});
 // skips は先読みも待ちもせず、予定の位置へ飛ぶ（drift 起因ではない）。
 assert.deepEqual(plan(.1,{skips:true,cost:.4,since:.1}),{time:2,drift:false});
 assert.deepEqual(plan(.8,{skips:true,cost:.4,since:.1}),{time:2,drift:false});
 // 従来の videoSeek と、飛ぶかどうかは cooldown の外で一致する。
 for(const drift of [-1,-.6,-.4,0,.4,.6,1])for(const homing of [false,true])for(const skips of [false,true])
   assert.equal(!!plan(drift,{homing,skips}),core.videoSeek(drift,{homing,skips},limit));
});
