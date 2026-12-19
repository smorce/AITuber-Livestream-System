'use strict';
// TV の再生監視：メインスレッドが数秒止まっただけでは「Playback connection timed out」にしない。
// 実際に pong が返らないときは、これまでどおり失敗にする。
const {test}=require('node:test');
const assert=require('node:assert/strict');
const b=require('../bench/tv.bench.cjs');

const CFG={flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3};

async function start(h){
 h.idleVideo.play();
 await h.message({type:'hello',owner:true,generation:1,...CFG});
 await h.message({type:'utterance',id:'u1',generation:1,mode:'fixed',url:'/a.wav'});
 await h.step(2);
}

function failed(h){
 return h.sends.filter(s=>s.type==='failed');
}

test('TV：素材の読み込みでメインスレッドが3秒止まっても、タイムアウトにしない',async()=>{
 const h=b.tvHarness();
 await start(h);
 // 3秒ぶん時計だけが進み、その間タイマー（ping）は動かなかった状態＝長い同期処理。
 const now=h.sandbox.performance.now;
 h.sandbox.performance.now=()=>now()+3000;
 await h.step(1);
 h.sandbox.performance.now=now;
 await h.step(2);
 assert.deepEqual(failed(h),[]);
 assert.equal(h.tv.snapshot().phase,'prepared');  // 取り消されず、そのまま待っている
});

test('TV：pong が返らないまま ping が6回たまったら、タイムアウトにする',async()=>{
 const h=b.tvHarness({pong:false});
 await start(h);
 await h.step(80);   // 2秒：まだ5回未満
 assert.deepEqual(failed(h),[]);
 await h.step(80);   // 4秒：6回を超える
 const errs=failed(h);
 assert.equal(errs.length,1);
 assert.match(errs[0].message,/Playback connection timed out/);
});
