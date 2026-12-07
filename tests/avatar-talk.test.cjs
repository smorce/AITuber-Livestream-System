const {test}=require('node:test');
const assert=require('node:assert/strict');
const {talkTimeline,clipAt,trackAt,CLIP_FADE}=require('../web/avatar-core.js');

const near=(a,b,eps=1e-9)=>Math.abs(a-b)<=eps;
const strip=tl=>tl.map(e=>[e.clip,+e.start.toFixed(3)]);

test('しゃべり動画は表示した時刻から順につなぎ、つなぎ目は CLIP_FADE 秒重ねる。発話ごとに最初の動画が変わる',()=>{
 const tl=talkTimeline(20,{clips:[10,8],start:-.3,seed:0});
 assert.equal(CLIP_FADE,.3);
 assert.deepEqual(strip(tl).slice(0,3),[['talk:0',-.3],['talk:1',9.4],['talk:0',17.1]]);
 assert.ok(tl.at(-1).start+8>20+2,'話し終わりの後の切り替え中も動画が続かない');
 assert.equal(talkTimeline(20,{clips:[10,8],start:-.3,seed:1})[0].clip,'talk:1');
});

test('再生速度を上げると、動画の長さが短くなった分だけ早くつなぐ',()=>{
 const tl=talkTimeline(10,{clips:[10],start:0,rate:2});
 assert.deepEqual(strip(tl).slice(0,2),[['talk:0',0],['talk:0',4.7]]);
});

test('身ぶり動画は、最も身ぶりらしい時刻が対象語に重なるように差し込み、終わったらしゃべり動画に戻る',()=>{
 const tl=talkTimeline(12,{clips:[10],gestures:{wave:{duration:4,peak:1}},cues:[{gesture:'wave',anchor:3}],start:-.3});
 assert.deepEqual(strip(tl).slice(0,3),[['talk:0',-.3],['gesture:wave',2],['talk:0',5.7]]);
});

test('表示の直後や前の身ぶりの最中に重なる身ぶりは、間に合う時刻から出すか省く',()=>{
 const g={wave:{duration:4,peak:1},deny:{duration:3,peak:.5}};
 const early=talkTimeline(8,{clips:[10],gestures:g,cues:[{gesture:'wave',anchor:.2}],start:-.3});
 assert.deepEqual(strip(early)[0],['gesture:wave',-.3]);// しゃべり動画を挟まず身ぶりから始める
 const busy=talkTimeline(12,{clips:[10],gestures:g,cues:[{gesture:'wave',anchor:3},{gesture:'deny',anchor:4}],start:-.3});
 assert.ok(!busy.some(e=>e.clip==='gesture:deny'));
 const unknown=talkTimeline(12,{clips:[10],gestures:g,cues:[{gesture:'think',anchor:3}],start:-.3});
 assert.ok(unknown.every(e=>e.clip.startsWith('talk:')));
});

test('再生位置から、いまの動画とその中の時刻、切り替え中なら前の動画と重ねる割合を求める',()=>{
 const tl=[{clip:'talk:0',start:-.3},{clip:'gesture:wave',start:2},{clip:'talk:0',start:5.7}];
 assert.deepEqual(clipAt(tl,1,1),{clip:'talk:0',time:1.3,previous:null,previousTime:0,mix:1});
 const fade=clipAt(tl,2.15,1);
 assert.equal(fade.clip,'gesture:wave');assert.ok(near(fade.time,.15));
 assert.equal(fade.previous,'talk:0');assert.ok(near(fade.previousTime,2.45));assert.ok(near(fade.mix,.5));
 assert.ok(near(clipAt(tl,3,2).time,2));// 再生速度2倍
});

test('顔の追跡値はコマ番号で引き、範囲外は端の値',()=>{
 const track=[[1,0,0,0,0],[1.1,2,3,4,0],[1.2,4,6,8,0]];
 assert.deepEqual(trackAt(track,24,1/24+.001),[1.1,2,3,4]);
 assert.deepEqual(trackAt(track,24,-1),[1,0,0,0]);
 assert.deepEqual(trackAt(track,24,99),[1.2,4,6,8]);
});
