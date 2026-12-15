const {test}=require('node:test');
const assert=require('node:assert/strict');
const {bufferedAhead,stallProbe}=require('../web/avatar-core.js');

// TimeRanges の代わり（[開始,終わり] の組）。
const ranges=pairs=>({length:pairs.length,start:i=>pairs[i][0],end:i=>pairs[i][1]});

test('今の位置を含む読み込み済みの範囲の、先に残っている秒数を返す',()=>{
  assert.equal(bufferedAhead(ranges([[0,1.5],[2,4]]),1.2),.30000000000000004);
  assert.equal(bufferedAhead(ranges([[0,1.5],[2,4]]),3),1);
});

test('今の位置が読み込み済みの範囲の外なら 0',()=>{
  assert.equal(bufferedAhead(ranges([[0,1.5],[2,4]]),1.8),0);
  assert.equal(bufferedAhead(ranges([]),0),0);
  assert.equal(bufferedAhead(undefined,1),0);
});

test('止まっている間の様子は、最も悪いときの値をまとめる（速さは最大、readyState と残りは最小、一時停止は一度でも）',()=>{
  let probe=null;
  for(const sample of [
    {rate:1.1,ready:4,ahead:2,paused:false},
    {rate:1.3,ready:2,ahead:.4,paused:false},
    {rate:1.2,ready:3,ahead:.9,paused:true},
  ])probe=stallProbe(probe,sample);
  assert.deepEqual(probe,{rate:1.3,ready:2,ahead:.4,paused:true});
});

test('最初の様子はそのまま残す（元の値は変えない）',()=>{
  const sample={rate:1,ready:4,ahead:3,paused:false};
  const probe=stallProbe(null,sample);
  assert.deepEqual(probe,sample);
  assert.notEqual(probe,sample);
});

// 再生器の様子を止まりの記録に添える（bench の harness とスタブの動画要素で、流している途中に 0.4 秒止める）。
const {harness,manifestUrl}=require('../bench/avatar_player.bench.cjs');
test('体の映像の止まりの記録に、止まっている間の速さ・readyState・読み込み済みの残り・waiting の回数・再生器の数を添える',async()=>{
  const h=harness(),events=[];
  h.player.listen((type,event)=>events.push({type,...event}));
  const character=await h.player.load(manifestUrl);
  const graph=character.video.graph,index=graph.clips.findIndex(c=>c.file==='待機→説明.mp4'),clip=graph.clips[index];
  const plan=[{clip:index,slot:0,offset:0,start:0,end:clip.duration}];
  const base={clip:index,slot:0,plan,hold:false,rate:1,mouth:'closed',previousMouth:'closed',mouthMix:1,opening:0,jaw:0,breath:0};
  const step=1/96;
  let t=0;
  const frame=()=>{h.advance(t*1000);h.player.render(character,{...base,time:t,at:t});};
  frame();
  const element=clip.elements[0];
  element.buffered={length:1,start:()=>0,end:()=>1.2};
  element.networkState=2;
  for(;t<1;t+=step){element.currentTime=t;frame();}
  // ここから 0.4 秒、コマが進まない（readyState が 1 に落ち、waiting が1回来る）。
  const stuck=element.currentTime;
  element.readyState=1;
  element.fire('waiting');
  for(const end=t+.4;t<end;t+=step)frame();
  element.readyState=4;
  for(const end=t+.1;t<end;t+=step){element.currentTime=stuck+(t-end+.1);frame();}
  const stalls=events.filter(e=>e.type==='stall');
  assert.equal(stalls.length,1);
  const stall=stalls[0];
  assert.equal(stall.ready,1);
  assert.equal(stall.waits,1);
  assert.equal(stall.network,2);
  assert.equal(stall.paused,false);
  assert.ok(stall.rate>1,'遅れている間は速さの補正がかかっている');
  assert.ok(Math.abs(stall.ahead-(1.2-stuck))<.01);
  assert.ok(Number.isInteger(stall.elements)&&stall.elements>=1);
});

// ---- 止まる前2秒の様子（trace）と、その間にページがしたこと（marks） ----
const {traceRows,TRACE_SPAN}=require('../web/avatar-core.js');

test('trace: 終わりの時刻からの相対秒（ミリ秒に丸める）と、seeking・paused・描けたかの印にまとめる。TRACE_SPAN 秒より前は捨てる',()=>{
  const samples=[
    {at:7,cur:1,planned:1,ready:4,rate:1,seeking:false,paused:false,drawn:true},
    {at:9.5,cur:1.2004,planned:1.3,ready:4,rate:1.25,seeking:false,paused:false,drawn:true},
    {at:9.9,cur:1.2004,planned:1.7,ready:1,rate:1.4,seeking:true,paused:false,drawn:false},
    {at:10,cur:1.3,planned:1.8,ready:2,rate:1.4,seeking:false,paused:true,drawn:false},
  ];
  assert.equal(TRACE_SPAN,2);
  assert.deepEqual(traceRows(samples,10),[[-.5,1.2,1.3,4,1.25,4],[-.1,1.2,1.7,1,1.4,1],[0,1.3,1.8,2,1.4,2]]);
});

test('trace: 高いリフレッシュレート（144Hz）でも直近 240 行までにする',()=>{
  const samples=Array.from({length:288},(_,i)=>({at:8+i/144,cur:0,planned:0,ready:4,rate:1,seeking:false,paused:false,drawn:true}));
  const rows=traceRows(samples,8+287/144);
  assert.equal(rows.length,240);
  assert.equal(rows.at(-1)[0],0);
});

test('marks: 終わりの時刻からの相対秒と種類・値。TRACE_SPAN 秒より前は捨てる',()=>{
  const {markRows}=require('../web/avatar-core.js');
  assert.deepEqual(markRows([{at:7,kind:1,value:8},{at:9.2,kind:3,value:.5123},{at:9.95,kind:5,value:1}],10),[[-.8,3,.512],[-.05,5,1]]);
});

test('止まりの記録に、止まる前2秒の trace と marks（waiting・頭出し）を添える',async()=>{
  const h=harness(),events=[];
  h.player.listen((type,event)=>events.push({type,...event}));
  const character=await h.player.load(manifestUrl);
  const graph=character.video.graph,index=graph.clips.findIndex(c=>c.file==='待機→説明.mp4'),clip=graph.clips[index];
  const plan=[{clip:index,slot:0,offset:0,start:0,end:clip.duration}];
  const base={clip:index,slot:0,plan,hold:false,rate:1,mouth:'closed',previousMouth:'closed',mouthMix:1,opening:0,jaw:0,breath:0};
  const step=1/96;
  let t=0;
  const frame=()=>{h.advance(t*1000);h.player.render(character,{...base,time:t,at:t});};
  frame();
  const element=clip.elements[0];
  for(;t<1;t+=step){element.currentTime=t;frame();}
  const stuck=element.currentTime;
  element.readyState=1;
  element.fire('waiting');
  for(const end=t+.4;t<end;t+=step)frame();
  element.readyState=4;
  for(const end=t+.1;t<end;t+=step){element.currentTime=stuck+(t-end+.1);frame();}
  const stall=events.find(e=>e.type==='stall');
  assert.ok(Array.isArray(stall.trace)&&stall.trace.length>100,'約2秒ぶんのコマごとの様子');
  assert.ok(stall.trace.every(r=>r.length===6&&r[0]<=0&&r[0]>=-2));
  assert.equal(stall.trace.at(-1)[0],0);
  assert.ok(stall.trace.some(r=>r[3]===1),'readyState 1 のコマがある');
  assert.ok(stall.marks.some(m=>m[1]===5),'waiting の印がある');
  assert.ok(stall.marks.some(m=>m[1]===2),'切り替え（最初の描画）の印がある');
});

test('音声が終わり待機へ戻り始めた（homing になった）ときの印を、止まりの記録の marks に添える',async()=>{
  const h=harness(),events=[];
  h.player.listen((type,event)=>events.push({type,...event}));
  const character=await h.player.load(manifestUrl);
  const graph=character.video.graph,index=graph.clips.findIndex(c=>c.file==='説明→待機.mp4'),clip=graph.clips[index];
  const plan=[{clip:index,slot:0,offset:0,start:0,end:clip.duration}];
  const base={clip:index,slot:0,plan,hold:false,rate:1,mouth:'closed',previousMouth:'closed',mouthMix:1,opening:0,jaw:0,breath:0};
  const step=1/96;
  let t=0,homing=false;
  const frame=()=>{h.advance(t*1000);h.player.render(character,{...base,time:t,at:t,homing});};
  frame();
  const element=clip.elements[0];
  for(;t<1;t+=step){element.currentTime=t;frame();}
  homing=true;
  const stuck=element.currentTime;
  for(const end=t+.4;t<end;t+=step)frame();
  for(const end=t+.1;t<end;t+=step){element.currentTime=stuck+(t-end+.1);frame();}
  const stall=events.find(e=>e.type==='stall');
  assert.equal(stall.marks.filter(m=>m[1]===8).length,1);
});
