'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {crtHarness,tvHarness,read,TV_HTML}=require('../bench/tv.bench.cjs');

function speechTransitionHarness({rvfc=true,deadlineRoute='both'}={}){
 const html=read(TV_HTML);
 const transition=html.slice(html.indexOf('function createVideoFrameTracker('),html.indexOf("idleVideo.addEventListener('ended'"));
 // コントローラーを起動する前に、同じ VM と時計に HTML の切り替え処理を接続する。
 const source="'use strict';\n"+transition+`
 const clockInterval=globalThis.setInterval;
 const clockTimeout=globalThis.setTimeout;
 let skipTransitionTick=false;
 const setInterval=(fn,ms)=>clockInterval(ms===25?()=>{if(!skipTransitionTick)fn();}:fn,ms);
 const setTimeout=(fn,ms,...args)=>
   ${deadlineRoute==='tick'}&&ms===300?undefined:clockTimeout(fn,ms,...args);
 `+read('web/tv-controller.js');
 const h=tvHarness({source});
 const {sandbox,idleVideo,speechVideo}=h;
 sandbox.saveActiveTransform=()=>{};
 sandbox.loadActiveTransform=()=>{};
 let frameRequests=0;
 const frameCallbacks=new Map();
 if(rvfc){
   speechVideo.requestVideoFrameCallback=fn=>{
     frameCallbacks.set(++frameRequests,fn);
     return frameRequests;
   };
   speechVideo.cancelVideoFrameCallback=id=>frameCallbacks.delete(id);
 }
 const evalInTV=code=>vm.runInContext(code,sandbox);
 return {
   ...h,
   get pending(){return evalInTV('pendingTransition');},
   draw(){sandbox.finishPendingTransition();},
   presentFirstFrame(){
     assert.equal(frameCallbacks.size,1);
     const [[id,callback]]=frameCallbacks;
     frameCallbacks.delete(id);
     callback(sandbox.performance.now(),{presentedFrames:1});
   },
   async start(mode,{stalled=false,startAtBoundary=false}={}){
     idleVideo.play();
     await h.message({type:'hello',owner:true,generation:1,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3});
     await h.message({type:'utterance',id:'u1',generation:1,mode,url:'/test-audio',video_url:'/test-video'});
     if(mode==='lipsync'){
       speechVideo.dispatch('loadstart');
       speechVideo.dispatch('loadeddata');
       await h.step();
     }
     assert.equal(h.tv.snapshot().phase,'prepared');
     if(mode==='fixed'&&startAtBoundary){
       // 終端で音声も開始させ、重なり期限と描画保留の起点をそろえる。
       await h.step();
     }else if(mode==='fixed'){
       idleVideo.currentTime=idleVideo.duration-.14;
       await h.step(4);
       assert.equal(h.tv.snapshot().phase,'playing');
       assert.equal(this.pending,null);
     }
     if(deadlineRoute==='timer')evalInTV('skipTransitionTick=true');
     if(stalled)speechVideo.playbackRate=0;
     idleVideo.ended=true;
     idleVideo.pause();
     idleVideo.dispatch('ended');
     assert.equal(this.pending?.to,speechVideo);
     assert.equal(sandbox.video,idleVideo);
     assert.equal(frameRequests,rvfc?1:0);
   },
   async advance(steps){
     for(let i=0;i<steps;i++){
       await h.step();
       this.draw();
     }
   },
   terminal(){return h.sends.filter(e=>['failed','cancelled','ended'].includes(e.type));},
 };
}

test('60fps の動画は96回の rAF で60回だけ転送し、グレインだけが変わるコマも描画する',()=>{
 const c=crtHarness({frameMs:1000/96,videoFps:60});
 c.frame(96);
 assert.equal(c.counts.draw,62);
 assert.equal(c.uploads.length,60);
 assert.equal(c.idle.pendingFrameCallbacks().length,1);
});

test('96fps の入力では全96コマが転送・描画される',()=>{
 const c=crtHarness({frameMs:1000/96,videoFps:96});
 c.frame(96);
 assert.equal(c.counts.draw,96);
 assert.equal(c.uploads.length,96);
});

test('表示中・切り替え先以外は監視せず、通知を受けただけでは再予約しない',()=>{
 const c=crtHarness({videoFrameCallback:true});
 const next=c.video('next',3),unused=c.video('unused',3);
 c.ctx.videos.push(next,unused);
 c.frame();
 assert.equal(c.idle.pendingFrameCallbacks().length,1);
 assert.equal(next.pendingFrameCallbacks().length,0);
 assert.equal(unused.pendingFrameCallbacks().length,0);
 c.ctx.switchVideo(next);
 assert.equal(next.pendingFrameCallbacks().length,1);
 next.present(1);
 c.idle.present(1);
 assert.equal(next.pendingFrameCallbacks().length,0);
 assert.equal(c.idle.pendingFrameCallbacks().length,0);
 c.frame();
 assert.equal(c.ctx.video,next);
 assert.equal(next.pendingFrameCallbacks().length,1);
 assert.equal(c.idle.pendingFrameCallbacks().length,0);
 assert.equal(unused.pendingFrameCallbacks().length,0);
});

test('rVFC 非対応では再生時刻が変わったときに転送する',()=>{
 const c=crtHarness();
 c.frame(5);
 assert.equal(c.uploads.length,5);
 c.idle.pause();
 c.frame(10);
 assert.equal(c.uploads.length,5);
});

test('再生時刻が進んで rVFC が500msを超えて届かない場合は恒久的に切り替える',()=>{
 const c=crtHarness({frameMs:100,videoFrameCallback:true});
 c.frame(5);
 assert.equal(c.uploads.length,1);
 const [late]=c.idle.pendingFrameCallbacks();
 c.frame();
 assert.equal(c.uploads.length,2);
 late(c.now,{presentedFrames:1});
 c.frame(2);
 assert.equal(c.uploads.length,4);
 assert.equal(c.idle.pendingFrameCallbacks().length,0);
});

test('一時停止や再生時刻が進まない間はフォールバックしない',()=>{
 const c=crtHarness({frameMs:100,videoFrameCallback:true});
 c.idle.pause();
 c.frame(10);
 c.idle.paused=false;
 c.idle.readyState=1;
 c.frame(10);
 c.idle.readyState=4;
 c.frame();
 assert.equal(c.uploads.length,1);
 c.idle.present(1);
 c.frame(8);
 assert.equal(c.uploads.length,2);

 const stalled=crtHarness({frameMs:100,videoFrameCallback:true,mode:'still'});
 stalled.ctx.isVideo=true;
 stalled.frame(10);
 assert.equal(stalled.uploads.length,1);
 assert.equal(stalled.idle.pendingFrameCallbacks().length,1);
});

test('loadstart はフォールバックを解除し、前のソースの通知を無視する',()=>{
 const c=crtHarness({frameMs:100,videoFrameCallback:true});
 c.frame(5);
 const [old]=c.idle.pendingFrameCallbacks();
 c.frame(2);
 assert.equal(c.uploads.length,3);
 c.idle.src='next.mp4';
 c.idle.dispatch('loadstart');
 c.frame(2);
 assert.equal(c.uploads.length,4);
 old(c.now,{presentedFrames:9});
 c.frame();
 assert.equal(c.uploads.length,4);
 c.idle.present(1);
 c.frame(2);
 assert.equal(c.uploads.length,5);
});

test('シーク完了・表示動画の切り替え・動画寸法の変化で各1回転送する',()=>{
 const c=crtHarness({videoFrameCallback:true});
 c.idle.present(1);
 c.frame(2);
 assert.equal(c.uploads.length,1);
 c.idle.seeking=true;
 c.idle.currentTime=1;
 c.frame();
 assert.equal(c.uploads.length,1);
 c.idle.seeking=false;
 c.idle.dispatch('seeked');
 c.frame(2);
 assert.equal(c.uploads.length,2);
 c.idle.videoWidth=640;
 c.frame(2);
 assert.equal(c.uploads.length,3);
 const next=c.video('next',3);
 c.ctx.videos.push(next);
 c.ctx.video=next;
 c.frame();
 assert.equal(next.pendingFrameCallbacks().length,1);
 c.frame(2);
 assert.equal(c.uploads.length,4);
 assert.equal(c.uploads.at(-1)[1],'next');
});

test('切り替え先で rVFC が発火しなくても再生時刻が進めば表示を切り替える',()=>{
 const c=crtHarness({frameMs:100,videoFrameCallback:true});
 const next=c.video('next',3);
 next.pause();
 c.ctx.videos.push(next);
 c.ctx.switchVideo(next);
 for(let i=1;i<=5;i++){
   next.currentTime=i/10;
   c.frame();
 }
 assert.equal(c.ctx.video,c.idle);
 next.currentTime=.6;
 c.frame();
 assert.equal(c.ctx.video,next);
 assert.equal(c.uploads.at(-1)[1],'next');
});

for(const [mode,label] of [['fixed','固定動画'],['lipsync','生成動画']]){
 for(const route of ['timer','tick']){
   test(`${label}の ${route} は rVFC のフォールバックまで切り替えを待つ`,async()=>{
     const h=speechTransitionHarness({deadlineRoute:route});
     await h.start(mode);
     const transition=h.pending;
     await h.advance(13);
     assert.deepEqual(h.terminal(),[]);
     assert.equal(h.pending,transition);
     await h.advance(7);
     assert.equal(h.sandbox.video,h.idleVideo);
     assert.equal(h.pending,transition);
     await h.advance(1);
     assert.equal(h.sandbox.video,h.speechVideo);
     assert.equal(h.pending,null);
     assert.deepEqual(h.terminal(),[]);
   });

   test(`${label}の ${route} は初回 rVFC 後に元の重なり期限で失敗する`,async()=>{
     const h=speechTransitionHarness({deadlineRoute:route});
     await h.start(mode,{startAtBoundary:true});
     const transition=h.pending;
     await h.step(4);
     h.presentFirstFrame();
     assert.equal(h.pending,transition);
     assert.equal(h.sandbox.video,h.idleVideo);
     await h.step(7);
     assert.deepEqual(h.terminal(),[]);
     assert.equal(h.pending,transition);
     await h.step();
     if(route==='tick')assert.deepEqual(h.terminal(),[]);
     const atDeadline=h.terminal();
     await h.step();
     const expected=[['failed',mode==='lipsync'&&route==='timer'
       ?'Generated video transition timeout':'Speech video transition timeout']];
     assert.deepEqual(h.terminal().map(e=>[e.type,e.message]),expected);
     if(route==='timer')assert.deepEqual(atDeadline.map(e=>[e.type,e.message]),expected);
     assert.notEqual(h.pending?.to,h.speechVideo);
     h.draw();
     assert.notEqual(h.sandbox.video,h.speechVideo);
   });

   test(`${label}の ${route} は再生時刻が止まったままなら期限内に失敗する`,async()=>{
     const h=speechTransitionHarness({deadlineRoute:route});
     await h.start(mode,{stalled:true});
     await h.advance(23);
     assert.deepEqual(h.terminal(),[]);
     assert.equal(h.pending?.to,h.speechVideo);
     await h.advance(1);
     if(route==='tick'){
       assert.deepEqual(h.terminal(),[]);
       await h.advance(1);
     }
     assert.deepEqual(h.terminal().map(e=>[e.type,e.message]),[[
       'failed',
       mode==='lipsync'&&route==='timer'?'Generated video transition timeout':'Speech video transition timeout',
     ]]);
     assert.notEqual(h.pending?.to,h.speechVideo);
     assert.notEqual(h.sandbox.video,h.speechVideo);
   });
 }
}

test('元の重なり期限を過ぎた初回 rVFC を受けると延期済みタイマーも元の期限を使う',async()=>{
 const h=speechTransitionHarness({deadlineRoute:'timer'});
 await h.start('lipsync');
 const transition=h.pending;
 await h.step(13);
 assert.deepEqual(h.terminal(),[]);
 h.presentFirstFrame();
 assert.equal(h.pending,transition);
 assert.equal(h.sandbox.video,h.idleVideo);
 await h.step();
 assert.deepEqual(h.terminal().map(e=>[e.type,e.message]),[['failed','Generated video transition timeout']]);
 await h.advance(11);
 assert.deepEqual(h.terminal().map(e=>e.type),['failed']);
 assert.notEqual(h.sandbox.video,h.speechVideo);
});

test('rVFC 非対応の短い生成動画は初回描画前に終了しても確定し、終了通知は1回だけ送る',async()=>{
 const h=speechTransitionHarness({rvfc:false});
 h.speechVideo.duration=.025;
 await h.start('lipsync');
 h.speechVideo.dispatch('playing');
 await h.step();
 assert.equal(h.speechVideo.ended,true);
 assert.equal(h.speechVideo.paused,true);
 assert.deepEqual(h.terminal(),[]);
 h.draw();
 assert.equal(h.sandbox.video,h.speechVideo);
 assert.notEqual(h.pending?.to,h.speechVideo);
 assert.deepEqual(h.terminal().map(e=>e.type),['ended']);
 await h.advance(2);
 assert.deepEqual(h.terminal().map(e=>e.type),['ended']);
 assert.equal(h.sends.filter(e=>e.type==='audio_ended').length,1);
});

test('rVFC 非対応では playing 後に初回描画前で一時停止しても短い動画への切り替えを確定する',async()=>{
 const h=speechTransitionHarness({rvfc:false});
 await h.start('fixed');
 h.speechVideo.dispatch('playing');
 h.speechVideo.currentTime=.025;
 h.speechVideo.pause();
 h.draw();
 assert.equal(h.sandbox.video,h.speechVideo);
 assert.equal(h.pending,null);
});

test('rVFC 非対応でも切り替え前や変更前のソースの playing で保留を解かない',async()=>{
 const h=speechTransitionHarness({rvfc:false});
 vm.runInContext('videoFrames.observe(speechVideo)',h.sandbox);
 h.speechVideo.play();
 h.speechVideo.dispatch('playing');
 h.speechVideo.pause();
 await h.start('fixed');
 const transition=h.pending;
 h.speechVideo.pause();
 h.draw();
 assert.equal(h.pending,transition);

 h.speechVideo.play();
 h.speechVideo.dispatch('playing');
 h.speechVideo.pause();
 h.speechVideo.ended=true;
 h.speechVideo.dispatch('ended');
 h.speechVideo.src='replacement';
 h.speechVideo.dispatch('loadstart');
 h.speechVideo.ended=false;
 h.draw();
 assert.equal(h.pending,transition);

 h.speechVideo.play();
 h.speechVideo.dispatch('playing');
 h.speechVideo.pause();
 h.draw();
 assert.equal(h.sandbox.video,h.speechVideo);
 assert.equal(h.pending,null);
 assert.deepEqual(h.terminal(),[]);
});

test('rVFC 非対応の切り替えには初回通知の猶予を適用しない',async()=>{
 const h=speechTransitionHarness({rvfc:false,deadlineRoute:'timer'});
 await h.start('lipsync',{stalled:true});
 await h.advance(12);
 assert.deepEqual(h.terminal().map(e=>e.message),['Generated video transition timeout']);
 assert.notEqual(h.pending?.to,h.speechVideo);
});
