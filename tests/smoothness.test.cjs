const {test}=require('node:test');
const assert=require('node:assert/strict');
const {sample,steps}=require('../tools/smoothness.cjs');

test('60Hz の期限を過ぎたら前の絵を保持する',()=>{
 const rows=[0,17,49].map((t,i)=>({t,i}));
 assert.deepEqual(sample(rows,60).map(r=>r.i),[0,0,1]);
});
test('切替を飛びに数えず、重複は残す',()=>{
 assert.deepEqual(steps([{i:8},{i:8},{i:11},{file:'b',i:0}]),[0,3]);
});
test('96fps を60Hzと165Hzで選ぶ',()=>{
 const rows=Array.from({length:97},(_,i)=>({t:i*1000/96,i}));
 for(const [hz,n] of [[60,0],[165,69]]){
  const d=steps(sample(rows,hz));
  assert.equal(d.length,hz);
  assert.equal(d.filter(x=>!x).length,n);
 }
});
