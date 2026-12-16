const {test}=require('node:test');
const near=(a,b)=>a.length===b.length&&a.every((v,i)=>Math.abs(v-b[i])<1e-9);
const assert=require('node:assert/strict');
const {shownTime,smoothOpenings,mouthAliases,jawTrack,FRAME_LAG}=require('../web/avatar-core.js');

test('体と口の位置には、見張り中の再生器に届いた表示コマの時刻（mediaTime）を使う',()=>{
 const element={currentTime:1.237},watch={element,mediaTime:1.229,at:10,fresh:true};
 assert.equal(shownTime(watch,element,10.05),1.229);
 // 新しいコマが届くまで（同じ表示コマの間）は同じ時刻のまま。
 element.currentTime=1.24;
 assert.equal(shownTime(watch,element,10.06),1.229);
});

test('表示コマの時刻が使えないときは currentTime に戻す（非対応・別の再生器・見張り開始後に未着・知らせが止まった）',()=>{
 const element={currentTime:2},watch={element,mediaTime:1.5,at:10,fresh:true};
 assert.equal(shownTime(null,element,10),2);
 assert.equal(shownTime(watch,{currentTime:3},10),3);
 assert.equal(shownTime({...watch,fresh:false},element,10),2);
 assert.equal(shownTime(watch,element,10+FRAME_LAG+.01),2);
});

test('開き幅は前後の開いたコマとだけ対称にならし、速い揺れを小さくする',()=>{
 const shapes=Array(8).fill('i'),openings=[.6,1,.6,1,.6,1,.6,1];
 const out=smoothOpenings(openings,shapes);
 const swing=a=>Math.max(...a.slice(1,7))-Math.min(...a.slice(1,7));
 assert.ok(swing(out)<swing(openings)/2,out.join());
 // 前後対称：左右を反転した入力は、反転した出力になる（時刻がずれない）。
 assert.ok(near(smoothOpenings([...openings].reverse(),shapes),[...out].reverse()));
 // 一定の開きは変えない。
 assert.ok(near(smoothOpenings([.8,.8,.8],['a','a','a']),[.8,.8,.8]));
});

test('閉じた口に挟まれた短い音節と、閉じたコマの値は変えない',()=>{
 const shapes=['closed','a','closed','i','i','closed'],openings=[.58,1,.58,.7,.9,.58];
 const out=smoothOpenings(openings,shapes);
 assert.equal(out[1],1);
 assert.equal(out[0],.58);assert.equal(out[2],.58);assert.equal(out[5],.58);
 assert.ok(Math.abs(out[3]-(.7*2+.9)/3)<1e-9&&Math.abs(out[4]-(.9*2+.7)/3)<1e-9);
});

test('同じ絵の口の形（ロゼの い・う・お・半分）は、あごの開きもそろえる',()=>{
 const mouths={closed:'口/closed.png',half:'口/i.png',a:'口/a.png',i:'口/i.png',u:'口/i.png',e:'口/e.png',o:'口/i.png'};
 const alias=mouthAliases(mouths);
 assert.deepEqual(alias,{half:'i',u:'i',o:'i'});
 const level=shape=>jawTrack(Array(9).fill(shape),Array(9).fill(1),alias)[4];
 assert.equal(level('o'),level('i'));assert.equal(level('u'),level('i'));assert.equal(level('half'),level('i'));
 assert.ok(level('a')>level('i'));
 // 絵が別なら今までどおり。
 assert.deepEqual(mouthAliases({i:'i.png',u:'u.png',o:'o.png'}),{});
});

test('表示の知らせが止まって再生時刻だけ進むときは、実際に描かれるコマ（VideoFrame）の時刻に合わせる',()=>{
 const {shownTime,FRAME_LAG}=require('../web/avatar-core.js');
 const element={currentTime:2},watch={element,mediaTime:1.5,at:10,fresh:true},late=10+FRAME_LAG+.01;
 let reads=0,actual=1.52;const read=()=>{reads++;return actual;};
 assert.equal(shownTime(watch,element,10.05,read),1.5);assert.equal(reads,0);
 assert.equal(shownTime(watch,element,late,read),1.52);
 actual=1.56;
 assert.equal(shownTime(watch,element,late+.01,read),1.52);assert.equal(reads,1);
 assert.equal(shownTime(watch,element,late+.051,read),1.56);assert.equal(reads,2);
 // 読めないときは currentTime（失敗した読み取りも連打しない）。
 assert.equal(shownTime(watch,element,late+.11,()=>{reads++;return null;}),2);
 element.currentTime=2.01;
 assert.equal(shownTime(watch,element,late+.12,read),2.01);assert.equal(reads,3);
 // 通知が復帰したらキャッシュを使わず即座に合わせる。
 watch.at=late+.12;watch.mediaTime=1.99;
 assert.equal(shownTime(watch,element,late+.13,read),1.99);assert.equal(reads,3);
 assert.equal(shownTime(watch,{currentTime:1.5},late,read),1.5);
 assert.equal(shownTime({...watch,element:{currentTime:1.4}},{currentTime:1.4},late,read),1.4);
});

test('VideoFrame の時刻は秒にして返し、必ず close する。未対応・例外では null',()=>{
 const {videoFrameTime}=require('../web/avatar-core.js');
 const closed=[];
 class Frame{constructor(el){this.timestamp=el.t;}close(){closed.push(this.timestamp);}}
 assert.equal(videoFrameTime({t:1520000},Frame),1.52);
 assert.deepEqual(closed,[1520000]);
 assert.equal(videoFrameTime({t:1},undefined),null);
 assert.equal(videoFrameTime({},class{constructor(){throw new Error('not ready');}}),null);
 class Broken{get timestamp(){throw new Error('closed');}close(){closed.push('broken');}}
 assert.equal(videoFrameTime({},Broken),null);
 assert.equal(closed.at(-1),'broken');
 class BadClose{constructor(){this.timestamp=2e6;}close(){throw new Error('x');}}
 assert.equal(videoFrameTime({},BadClose),2);
});

test('前の口と同じ絵なら重ねず1回だけ描く',()=>{
 const {mouthDraws}=require('../web/avatar-core.js');
 assert.deepEqual(mouthDraws('i','o',.4,true),[['o',1]]);
 assert.deepEqual(mouthDraws('a','o',.4,false),[['a',1],['o',.4]]);
 assert.deepEqual(mouthDraws('a','o',1,false),[['o',1]]);
});
