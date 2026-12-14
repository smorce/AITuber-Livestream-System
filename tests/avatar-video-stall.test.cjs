const {test}=require('node:test');
const assert=require('node:assert/strict');
const {videoStall,VIDEO_STALL}=require('../web/avatar-core.js');

// 流している間、毎回の描画で新しいコマを描けたか（drawn）を渡していく。
function run(steps){
  let stall=null;const ended=[];
  for(const step of steps){stall=videoStall(stall,step);if(stall.ended)ended.push(+stall.ended.toFixed(3));}
  return ended;
}
const frames=(from,to,drawn,playing=true)=>Array.from({length:Math.round((to-from)*60)},(_,i)=>({now:from+i/60,drawn,playing}));

test('新しいコマが描けている間は、止まりを知らせない',()=>{
  assert.deepEqual(run(frames(0,2,true)),[]);
});

test('体の映像が VIDEO_STALL 秒より長く止まったら、動き出したときに止まっていた時間を一度だけ知らせる',()=>{
  const ended=run([...frames(0,1,true),...frames(1,1.9,false),...frames(1.9,3,true)]);
  assert.equal(ended.length,1);
  assert.ok(Math.abs(ended[0]-.9)<.03);
});

test('短い止まりと、わざと止めている間（hold）は知らせない',()=>{
  assert.deepEqual(run([...frames(0,1,true),...frames(1,1+VIDEO_STALL/2,false),...frames(1+VIDEO_STALL/2,2,true)]),[]);
  assert.deepEqual(run([...frames(0,1,true),...frames(1,3,false,false),...frames(3,4,true)]),[]);
});

test('描かない間（発話の前など）が空いても、止まりとは数えない',()=>{
  assert.deepEqual(run([...frames(0,.5,true),...frames(8,9,true)]),[]);
});
