'use strict';
// 動画要素の保持数（VIDEO_KEEP）の実効計測と解放漏れの点検。
// bench の harness（スタブの動画要素）で、実際の videos.json の graph に、乱数シードを固定した発話を300回流し、
// 生きた動画要素・孤児（loaded に無いのに src を持つ要素）・未解除の rVFC・診断記録の大きさなどが上限内に収まるかを見る。
// KEEP を 40/24/16 に差し替えた場合の「生きた要素数のピーク」と「再取得（要素の作り直し）回数」も計算して出す
// （web/avatar-player.js は変えず、読み込んだソースの定数を文字列置換して vm で評価する）。

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const core=require('../web/avatar-core.js');

const BENCH=require.resolve('../bench/avatar_player.bench.cjs');
const PLAYER=path.join(__dirname,'..','web','avatar-player.js');
const SPEECHES=300,STEP=1/30;

// bench を読み直し、avatar-player.js の VIDEO_KEEP だけを keep に差し替えた harness を返す（null なら元のまま）。
function benchWith(keep){
 if(keep==null)return require(BENCH);
 const original=fs.readFileSync;
 delete require.cache[BENCH];
 fs.readFileSync=function(file,...args){
   const text=original.call(this,file,...args);
   if(path.resolve(String(file))!==PLAYER)return text;
   const replaced=text.replace('const VIDEO_KEEP=40;',`const VIDEO_KEEP=${keep};`);
   if(!text.includes('const VIDEO_KEEP=40;'))throw new Error('VIDEO_KEEP の定義が見つからない');
   return replaced;
 };
 try{return require(BENCH);}finally{fs.readFileSync=original;delete require.cache[BENCH];}
}

function random(seed){
 return ()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;};
}
// 軽い合成音声（話す区間と黙る区間を交互に）。
function audio(seconds,rand){
 const sampleRate=8000,samples=new Float32Array(Math.round(seconds*sampleRate)),f=150+rand()*150;
 for(let i=0;i<samples.length;i++)samples[i]=Math.sin(2*Math.PI*f*i/sampleRate)*.2*(i%(sampleRate/2)<sampleRate/3);
 return {duration:samples.length/sampleRate,sampleRate,numberOfChannels:1,getChannelData:()=>samples};
}

async function run(keep=null,{speeches=SPEECHES,seed=20261215}={}){
 const {harness,manifestUrl}=benchWith(keep);
 const h=harness({record:true});
 const character=await h.player.load(manifestUrl);
 const video=character.video,clips=video.graph.clips,tags=Object.keys(video.tags);
 const rand=random(seed);
 const max={live:0,kept:0,orphans:0,activeOut:0,watches:0,events:0,storage:0,stalls:0,layers:0};
 const orphanSamples=[],owner=new Map();
 // 要素 → 「クリップ:slot」。作り直し（再取得）を数えるため、作られた直後（発話の準備と描画の後）に見ておく。
 const own=()=>{
   if(owner.size===h.videos.length)return;
   clips.forEach((clip,i)=>(clip.elements??[]).forEach((e,slot)=>{if(e&&!owner.has(e))owner.set(e,i+':'+slot);}));
 };
 let now=0;
 own();
 const measure=label=>{
   const loaded=new Set(video.loaded);
   const live=h.videos.filter(e=>e.src);
   let kept=0,orphans=0,activeOut=0;
   clips.forEach((clip,i)=>{for(const e of clip.elements??[])if(e)kept++;});
   for(const e of live){
     const index=clips.findIndex(c=>c.elements?.includes(e));
     if(index<0||!loaded.has(index)){
       // 映っている要素はそのクリップが loaded から外れていても使用中（切り替えで映らなくなった時点で手放す）。
       if(e===video.active){activeOut++;continue;}
       orphans++;if(orphanSamples.length<5)orphanSamples.push({label,file:index<0?null:clips[index].file,active:e===video.active});}
   }
   const stats={live:live.length,kept,orphans,activeOut,watches:h.pendingWatches,events:h.player.videoEvents().length,
     storage:Buffer.byteLength(h.storage.get('aituber.videoEvents')??''),stalls:video.stalls?.length??0,layers:character.layers.size};
   for(const key of Object.keys(max))max[key]=Math.max(max[key],stats[key]);
 };
 const frame=item=>(position,t)=>{
   now+=STEP;h.advance(now*1000);
   const state=h.player.frameState(item,position,t);
   const e=clips[state.clip].elements?.[state.slot??0];
   // 流している要素は予定どおり進み、コマも届くことにする（seek はすぐ済む）。
   if(e&&!state.hold){e.currentTime=state.time;e.present?.(state.time);}
   h.player.render(character,state);own();
   h.calls.length=0;h.loads.length=0;
 };
 for(let n=0;n<speeches;n++){
   const seconds=1+rand()*5,count=Math.floor(rand()*4);
   const gestures=Array.from({length:count},()=>({gesture:tags[Math.floor(rand()*tags.length)],anchor:rand()*seconds}));
   const speech=h.player.speech(character,gestures,audio(seconds,rand));
   own();
   h.player.warm(character,null,speech);
   const item={character,speech},draw=frame(item);
   for(let p=-speech.lead;p<speech.end+.3;p+=STEP)draw(p,now);
   // 発話の間の待機。
   const idle=frame({character});
   for(let i=0,k=Math.floor(rand()*20);i<k;i++)idle(-Infinity,now);
   measure(n);
 }
 own();
 const distinct=new Set(owner.values()).size;
 return {max,orphanSamples,created:h.videos.length,refetch:h.videos.length-distinct,unknown:h.videos.length-owner.size,clips:clips.length,video,h,character};
}

test('300回の発話で、動画要素・rVFC・診断記録が上限内に収まり、孤児の要素が残らない',async()=>{
 const {max,orphanSamples,created,clips}=await run();
 const KEEP=40;
 console.log('retention(KEEP=40):',JSON.stringify({...max,created,clips}));
 assert.ok(max.live<=2*KEEP+1,`生きた動画要素 ${max.live} > ${2*KEEP+1}`);
 assert.ok(max.kept<=2*KEEP+1,`clip.elements に残る要素 ${max.kept} > ${2*KEEP+1}`);
 assert.equal(max.orphans,0,`loaded に無いのに src を持つ要素: ${JSON.stringify(orphanSamples)}`);
 assert.ok(max.watches<=1,`未解除の rVFC ${max.watches}`);
 assert.ok(max.events<=core.VIDEO_EVENT_LOG,`videoEvents ${max.events}`);
 assert.ok(max.stalls<=20,`stalls ${max.stalls}`);
 assert.ok(max.layers<=64,`layers ${max.layers}`);
 // 20件の記録の JSON。1件はおおむね 300 バイト未満。
 assert.ok(max.storage<=core.VIDEO_EVENT_LOG*400,`sessionStorage ${max.storage} バイト`);
});

test('追い出した要素を描画の状態（frameElement・poseElement・frameWatch）が握り続けない',async()=>{
 const {video}=await run(null,{speeches:60});
 const loaded=new Set(video.loaded);
 const owned=e=>video.graph.clips.some((c,i)=>loaded.has(i)&&c.elements?.includes(e));
 for(const key of ['frameElement','poseElement']){
   const e=video[key];
   if(e&&e!==video.active)assert.ok(owned(e)||!e.src,`${key} が src を持つまま追い出された要素を指す`);
 }
 if(video.frameWatch)assert.equal(video.frameWatch.element,video.active);
});

test('KEEP を 40/24/16 にしたときの生きた要素数のピークと再取得回数（報告用）',async()=>{
 const rows=[];
 for(const keep of [40,24,16]){
   const {max,created,refetch,unknown,clips}=await run(keep);
   // 再取得: 一度作った要素を手放した後、同じクリップ・slot の要素を作り直した回数（= 作った総数 - 異なるクリップ・slot の数）。
   assert.equal(unknown,0,'どのクリップのものか分からない要素がある');
   rows.push({keep,peakLive:max.live,peakKept:max.kept,orphans:max.orphans,created,refetch,clips});
 }
 console.log('retention table:',JSON.stringify(rows));
 for(const r of rows){
   assert.ok(r.peakLive<=2*r.keep+1);
   assert.equal(r.orphans,0);
 }
});
