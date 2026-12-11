const {test}=require('node:test');
const assert=require('node:assert/strict');
const {poseTimeline,phrases,timelineAt,eyesAt,blinkAt,LAYER_FADE,IN_SECONDS}=require('../web/avatar-core.js');

const near=(a,b,eps=1e-9)=>Math.abs(a-b)<=eps;
const strip=tl=>tl.map(e=>[e.name,+e.start.toFixed(4)]);
// 1/12秒ごとの口の段階を、[段階, 区間数] の並びから作る。
const levels=(...runs)=>runs.flatMap(([level,n])=>Array(n).fill(level));

test('前後の絵を LAYER_FADE 秒かけて重ねる',()=>{
 const tl=[{name:null,start:-Infinity},{name:'a',start:1},{name:'b',start:2}];
 assert.deepEqual(timelineAt(tl,.5),{name:null,previous:null,mix:1});
 const half=timelineAt(tl,1+LAYER_FADE/2);
 assert.equal(half.name,'a');assert.equal(half.previous,null);assert.ok(near(half.mix,.5));
 assert.deepEqual(timelineAt(tl,1.5),{name:'a',previous:'a',mix:1});
 assert.equal(timelineAt(tl,2).previous,'a');
 assert.equal(timelineAt(tl,2).mix,0);
});

test('話のまとまり：0.25秒以上の無音で区切る。短い息継ぎではつなげる',()=>{
 const lv=levels(['open',6],['closed',2],['half',6],['closed',4],['open',12],['closed',3]);
 assert.deepEqual(phrases(lv).map(p=>[+p.start.toFixed(4),+p.end.toFixed(4)]),[[0,+(14/12).toFixed(4)],[1.5,2.5]]);
 assert.deepEqual(phrases(levels(['closed',5])),[]);
});

const POSES={neutral:{},tilt_left:{},tilt_right:{},hand_chest:{in:'hand_chest_in'},
 deny:{in:'deny_in',b:'deny_b'},palm_up:{in:'palm_up_in'},palm_up_tilt:{},hand_chest_in:{},deny_in:{},deny_b:{},palm_up_in:{}};
const TAGS={deny:['deny'],palm_up:['palm_up','palm_up_tilt'],wave:['wave']};
const CALM=['neutral','tilt_left','tilt_right','hand_chest'];
const plan=(lv,cues=[],seed=0)=>poseTimeline(lv,lv.length/12,{poses:POSES,tags:TAGS,calm:CALM,cues,seed});
const nameAt=(tl,t)=>tl.filter(e=>e.start<=t).at(-1).name;

test('タグがなければ、最初は正面のまま、区切りごとに落ち着いた姿勢から前と違うものを選ぶ',()=>{
 const lv=levels(['open',12],['closed',6],['open',12],['closed',6],['open',12]);
 for(const seed of [0,1,2,3,4,5]){
  const tl=plan(lv,[],seed);
  assert.equal(nameAt(tl,-1),'neutral');
  assert.equal(nameAt(tl,.9),'neutral');
  const second=nameAt(tl,2),third=nameAt(tl,3.5);
  assert.ok(CALM.includes(second)||second==='hand_chest_in');
  assert.notEqual(second,'neutral');
  assert.notEqual(third,second);
  assert.equal(nameAt(tl,4),'neutral');// 音声の終わりまでに正面へ戻る
  for(let i=1;i<tl.length;i++)assert.ok(tl[i].start>tl[i-1].start);
 }
 const shapes=new Set([0,1,2,3,4,5].map(seed=>plan(lv,[],seed).map(e=>e.name).join()));
 assert.ok(shapes.size>1,'発話ごとに選び方が変わらない');
});

test('タグの姿勢は対象語の0.2秒前に動き始めのコマから入り、次の区切りまで続ける',()=>{
 const lv=levels(['open',24],['closed',6],['open',12]);
 const tl=plan(lv,[{gesture:'deny',anchor:0}]);
 assert.equal(nameAt(tl,-.25),'neutral');
 assert.equal(nameAt(tl,-.2),'deny_in');
 assert.equal(nameAt(tl,-.2+IN_SECONDS),'deny');
 assert.equal(nameAt(tl,1.5),'deny_b');// 長く続く間は小さな変化のコマと入れ替える
 assert.equal(nameAt(tl,1.9),'deny_b');
 assert.notEqual(nameAt(tl,2.5),'deny');// 次の区切りで別の姿勢へ
});

test('文の途中のタグは、その位置で切り替える。区切りの直前のタグは区切りの切り替えを置き換える',()=>{
 const lv=levels(['open',36]);
 const tl=plan(lv,[{gesture:'palm_up',anchor:1}]);
 assert.equal(nameAt(tl,.79),'neutral');
 assert.equal(nameAt(tl,.8),'palm_up_in');
 assert.equal(nameAt(tl,2),'palm_up');
 const lv2=levels(['open',12],['closed',6],['open',24]);
 const tl2=plan(lv2,[{gesture:'deny',anchor:1.6}]);
 assert.deepEqual(tl2.filter(e=>e.start>1&&e.start<1.6).map(e=>e.name),['deny_in','deny']);
});

test('同じタグが続くと候補を順に使う。使えないタグは無視する',()=>{
 const lv=levels(['open',12],['closed',6],['open',12],['closed',6],['open',12]);
 const tl=plan(lv,[{gesture:'palm_up',anchor:0},{gesture:'palm_up',anchor:1.5},{gesture:'wave',anchor:3}]);
 assert.equal(nameAt(tl,.5),'palm_up');
 assert.equal(nameAt(tl,2),'palm_up_tilt');
 assert.ok(!tl.some(e=>e.name==='wave'));
});

test('話し終わりは動き始めのコマを通って正面へ戻る',()=>{
 const lv=levels(['open',24]);
 const tl=plan(lv,[{gesture:'deny',anchor:0}]);
 const tail=tl.filter(e=>e.start>1.5);
 assert.deepEqual(tail.map(e=>e.name),['deny_in','neutral']);
 assert.ok(tail.at(-1).start<=2);
});

test('まばたき：閉じる前後に半目をはさむ',()=>{
 const seq=[];
 for(let t=.1;t<4;t+=.01){const e=eyesAt(t);if(seq.at(-1)!==e)seq.push(e);}
 assert.deepEqual(seq,['open','half','closed','half','open']);
 for(let t=0;t<30;t+=.01)assert.equal(eyesAt(t)==='closed',blinkAt(t));
});
