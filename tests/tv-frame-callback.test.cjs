'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {crtHarness}=require('../bench/tv.bench.cjs');

test('60fps の動画は96回描画しても60回だけ転送する',()=>{
 const c=crtHarness({frameMs:1000/96,videoFps:60});
 c.frame(96);
 assert.equal(c.counts.draw,96);
 assert.equal(c.uploads.length,60);
 assert.equal(c.idle.pendingFrameCallbacks().length,1);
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
 c.frame();
 assert.equal(next.pendingFrameCallbacks().length,1);
 next.present(1);
 c.ctx.video=next;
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
