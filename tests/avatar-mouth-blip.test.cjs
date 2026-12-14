const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mouthState,jawTrack,SHAPE_RATE}=require('../web/avatar-core.js');

// 開いた口に挟まれた1コマだけの閉じ（録画で1コマだけ閉じてすぐ開く）。
const shapes=['closed','u','u','u','closed','a','a','a','closed','closed','closed','e','closed'];
const openings=shapes.map(s=>s==='closed'?.58:.9);
const speech={shapes,openings,jaw:jawTrack(shapes,openings),duration:shapes.length/SHAPE_RATE};
const at=f=>mouthState(speech,f/SHAPE_RATE);

test('開いた口に挟まれた1コマの閉じは、閉じた絵に切り替えず浅く閉じる',()=>{
 for(const f of [4,4.25,4.5,4.75,4.99])assert.notEqual(at(f).mouth,'closed',String(f));
 // 一番閉じるのは閉じのコマの真ん中で、開き幅は前後より小さい。
 assert.ok(at(4.5).opening<at(3.5).opening*.6,JSON.stringify(at(4.5)));
 assert.ok(at(4.5).opening<at(4.2).opening&&at(4.5).opening<at(4.8).opening);
 // 前半は前の口、後半は次の口（形が違うとき）。
 assert.equal(at(4.2).mouth,'u');assert.equal(at(4.8).mouth,'a');
});

test('浅い閉じの前後で開き幅がなめらかにつながり、次のコマで閉じた口を重ねない',()=>{
 const step=.05;let last=at(3).opening;
 for(let f=3+step;f<=6;f+=step){
  const o=at(f).opening;
  assert.ok(Math.abs(o-last)<.12,`jump at ${f.toFixed(2)}: ${last} -> ${o}`);
  last=o;
 }
 for(const f of [5,5.01,5.3])assert.notEqual(at(f).previousMouth,'closed',String(f));
 // 前後の口と同じ開きに戻る。
 assert.ok(Math.abs(at(3.5).opening-.9)<1e-9&&Math.abs(at(5.5).opening-.9)<1e-9);
});

test('2コマ以上の閉じ・語頭・語尾の閉じは今までどおり閉じた絵にする',()=>{
 for(const f of [0.5,8.5,9.5,10.5,12.5])assert.equal(at(f).mouth,'closed',String(f));
 assert.equal(at(11.5).mouth,'e');
});

test('あごも浅く閉じ、ゼロまで落とさない（長い閉じはゼロに近いまま）',()=>{
 const jaw=speech.jaw,open=jawTrack(shapes.map((s,i)=>i===4?'a':s),openings);
 assert.ok(jaw[4]<open[4]&&jaw[4]>.6*open[4],jaw.join());
 assert.ok(jaw[9]<.5*jaw[4]);
 // 前後が同じ口なら、一番低いのは閉じのコマ（時刻をずらさない）。
 const same=['closed','u','u','u','closed','u','u','u','closed'],j=jawTrack(same,same.map(()=>.9));
 assert.ok(j[4]<j[3]&&j[4]<j[5]&&j[4]>0,j.join());
});
