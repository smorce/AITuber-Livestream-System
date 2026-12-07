const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mouthLevels,mouthAt,gestureLead,poseAt,blinkAt,avatarOpacity,FADE_SECONDS}=require('../web/avatar-core.js');

function tone(seconds,db,rate=48000){
 const amplitude=db===null?0:10**(db/20)*Math.SQRT2;
 return Float32Array.from({length:Math.round(seconds*rate)},(_,i)=>amplitude*Math.sin(2*Math.PI*220*i/rate));
}
function concat(...parts){const out=new Float32Array(parts.reduce((n,p)=>n+p.length,0));let o=0;for(const p of parts){out.set(p,o);o+=p.length;}return out;}

test('T-06 無音・−30dB・−15dBで閉じる・半分・開くを1/12秒ずつ選ぶ',()=>{
 const rate=48000,w=1/12;
 const levels=mouthLevels([concat(tone(w,null),tone(w,-30),tone(w,-15))],rate);
 assert.deepEqual(levels,['closed','half','open']);
 // 24fps換算で各絵を2コマ保持する
 const frames=Array.from({length:6},(_,i)=>mouthAt(levels,(i+.5)/24));
 assert.deepEqual(frames,['closed','closed','half','half','open','open']);
});
test('しきい値の境界：−42dB以上で半分、−24dB以上で開く',()=>{
 const rate=48000,w=1/12;
 assert.deepEqual(mouthLevels([concat(tone(w,-42.5),tone(w,-41.5),tone(w,-24.5),tone(w,-23.5))],rate),['closed','half','half','open']);
});
test('複数チャンネルは全チャンネルのサンプルで音量を求める',()=>{
 const rate=48000,w=1/12;
 assert.deepEqual(mouthLevels([tone(w,-15),tone(w,null)],rate),['open']);// (−15dB と無音) の平均 ≈ −18dB
 assert.deepEqual(mouthLevels([tone(w,-40),tone(w,null)],rate),['closed']);// ≈ −43dB
});
test('区間境界はサンプルレートから求め、端数は最後の区間に入れる',()=>{
 assert.equal(mouthLevels([new Float32Array(44100)],44100).length,12);
 assert.equal(mouthLevels([new Float32Array(44101)],44100).length,13);
});
test('再生前・終了後・ゼロ振幅は閉じる',()=>{
 const levels=['open','open'];
 assert.equal(mouthAt(levels,-.01),'closed');
 assert.equal(mouthAt(levels,2/12),'closed');
 assert.equal(mouthAt(levels,0),'open');
 assert.deepEqual(mouthLevels([new Float32Array(4000)],48000),['closed']);
});
test('身ぶりの先行不足分は max(0, 0.2 − anchor) の最大値',()=>{
 assert.equal(gestureLead([]),0);
 assert.equal(gestureLead([{gesture:'deny',anchor:1.2}]),0);
 assert.ok(Math.abs(gestureLead([{gesture:'deny',anchor:0},{gesture:'palm_up',anchor:.15}])-.2)<1e-9);
});
test('T-05 身ぶりは対象語の0.2秒前に始まり600ms保持して通常に戻る',()=>{
 const g=[{gesture:'deny',anchor:0},{gesture:'palm_up',anchor:1.2}];
 assert.equal(poseAt(g,-.21,3),'neutral');
 assert.equal(poseAt(g,-.2,3),'deny');// 冒頭でも音声より先に動く
 assert.equal(poseAt(g,.39,3),'deny');
 assert.equal(poseAt(g,.4,3),'neutral');
 assert.equal(poseAt(g,.99,3),'neutral');
 assert.equal(poseAt(g,1.0,3),'palm_up');
 assert.equal(poseAt(g,1.1,1.1),'neutral');// 音声が終わったら通常
});
test('後から始まった身ぶりを優先し、同時刻なら本文で先のもの',()=>{
 assert.equal(poseAt([{gesture:'deny',anchor:.5},{gesture:'palm_up',anchor:.8}],.65,3),'palm_up');
 assert.equal(poseAt([{gesture:'deny',anchor:.5},{gesture:'palm_up',anchor:.8}],1.21,3),'neutral');
 assert.equal(poseAt([{gesture:'deny',anchor:.5},{gesture:'palm_up',anchor:.5}],.5,3),'deny');
});
test('まばたきは短時間だけ目を閉じ、間隔は一定でない',()=>{
 const step=.01,closed=[];
 for(let t=0;t<30;t+=step)if(blinkAt(t))closed.push(t);
 assert.ok(closed.length>0);
 const starts=closed.filter((t,i)=>i===0||t-closed[i-1]>step*1.5);
 const runs=starts.map(s=>closed.filter(t=>t>=s&&t<s+.5).length*step);
 assert.ok(runs.every(r=>r>=.08&&r<=.16));
 const gaps=starts.slice(1).map((s,i)=>+(s-starts[i]).toFixed(2));
 assert.ok(new Set(gaps).size>1);
 assert.ok(gaps.every(g=>g>=2));
});
test('待機動画との切り替えは0.2秒かけて重ねる：入るときは0→1、戻るときは1→0',()=>{
 assert.equal(FADE_SECONDS,.2);
 assert.equal(avatarOpacity({direction:'in',start:10},10),0);
 assert.ok(Math.abs(avatarOpacity({direction:'in',start:10},10.1)-.5)<1e-9);
 assert.equal(avatarOpacity({direction:'in',start:10},10.3),1);
 assert.equal(avatarOpacity({direction:'out',start:10},10),1);
 assert.ok(Math.abs(avatarOpacity({direction:'out',start:10},10.05)-.75)<1e-9);
 assert.ok(avatarOpacity({direction:'out',start:10},10.2)<1e-9);
 assert.equal(avatarOpacity(null,10),1);
});
