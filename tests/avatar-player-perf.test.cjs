'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {harness,manifest,graph,longest,manifestUrl}=require('../bench/avatar_player.bench.cjs');

function traceHash(calls){
 return createHash('sha256').update(JSON.stringify(calls,(_,value)=>Object.is(value,-0)?'-0':value)).digest('hex');
}

test('動画の体・胸・頬・口は、補間・同じ口画像・シーク中も想定した描画順と引数になる',async()=>{
 const clip={...longest,face:{chin:'99999',chest:'99999'}};
 const h=harness({record:true,clips:{...graph,clips:[clip]}});
 const c=await h.player.load(manifestUrl);
 const plan=[{clip:0,start:0,end:4,offset:0}];
 const state={clip:0,plan,opening:.75,mouth:'a',previousMouth:'closed',mouthMix:.43,jaw:.63,breath:1,rate:1};
 const element=h.videos[0];
 for(const [i,overrides] of [
   {time:0},{time:.012},{time:.014,mouth:'i',previousMouth:'u'},
   {time:.018,mouth:'e',previousMouth:'a',opening:1.15},
   {time:.02,jaw:0,breath:0,mouth:'closed',mouthMix:1},
   {time:.024,slot:1,hold:true,mouth:'o',previousMouth:'e',opening:1},
 ].entries()){
   h.advance(i*10);
   element.seeking=i===3;
   element.currentTime=overrides.time;
   if(i===1||i===4)element.present(overrides.time);
   h.player.render(c,{...state,...overrides});
 }
 assert.equal(c.canvas.frameVersion,6);
 assert.equal(h.pendingWatches,0);
 // 口角の下地と口の切り抜きを含む Canvas 操作列（描画元・全引数・合成方法・不透明度）。
 assert.equal(traceHash(h.calls),'20b032004a49b092ff74e4def7e7c19fa3b3eb4d9eb677407c28682aae0dfd43');
});

test('静止画の口・姿勢の合成と同一コマの省略、動画未準備時の姿勢代替は従来どおり',async()=>{
 const h=harness({record:true,clips:{...graph,clips:[longest]}});
 const c=await h.player.load(manifestUrl);
 const video=c.video;
 c.video=null;
 const state={pose:'neutral',eyes:'closed',mouth:'a',previousMouth:'closed',mouthMix:.40001,opening:.76};
 h.player.render(c,state);
 h.player.render(c,{...state,mouthMix:.40003});
 assert.equal(c.canvas.frameVersion,1);
 h.player.render(c,{...state,pose:'nod',previous:'neutral',mix:.65,scale:1.01,angle:.3});
 c.video=video;
 h.videos[0].readyState=1;
 h.player.render(c,{...state,clip:0,time:0,hold:true,pose:'nod'});
 assert.equal(c.canvas.frameVersion,3);
 assert.equal(traceHash(h.calls),'898943aa2937126bb62dec11d3410a7b703d84f572018b7d7469e4f473036182');
});

test('最長クリップの口座標を動画要素の準備中に温める',async()=>{
 const h=harness({clips:{...graph,clips:[longest]}});
 const c=await h.player.load(manifestUrl);
 assert.equal(h.counts.video,1);
 assert.equal(h.coreCalls.mouthPoseAt,1);
 const state=h.player.frameState({character:c},-Infinity,0);
 const retained={...state};
 h.player.render(c,state);
 h.player.frameState({character:c},0,10);
 assert.deepEqual({...state},retained);
 assert.equal(h.coreCalls.mouthPoseAt,2);
});

test('動画の口画像は順序と別名を保ち、読めない場合は静止画が使える',async()=>{
 const clipGraph={...graph,clips:[longest]};
 const ok=harness({record:true,clips:clipGraph,delay:2});
 const c=await ok.player.load(manifestUrl);
 const unique=[...new Set(Object.values(graph.mouths))];
 assert.deepEqual(ok.loads.filter(url=>url.includes('/videos/')).map(url=>decodeURIComponent(url.split('/videos/')[1])),unique);
 assert.equal(c.video.mouths.i,c.video.mouths.half);
 assert.equal(c.video.mouths.i,c.video.mouths.u);
 assert.equal(c.video.mouths.i,c.video.mouths.o);
 assert.equal(c.video.mouths.a.src.endsWith('/a.png'),true);
 const failed=harness({record:true,clips:clipGraph,delay:2,failImage:url=>url.includes('/videos/')&&url.endsWith('/closed.png')});
 const fallback=await failed.player.load(manifestUrl);
 assert.equal(fallback.video,null);
 assert.equal(failed.loads.filter(url=>url.includes('/videos/')).length,unique.length);
 assert.equal(failed.counts.video,0);
 const staticFailure=harness({man:{...manifest,videos:null},failImage:url=>url.endsWith('/mouth_closed.png')});
 await assert.rejects(staticFailure.player.load(manifestUrl),/口 closed/);
});
