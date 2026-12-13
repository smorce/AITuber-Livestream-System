const {test}=require('node:test');
const assert=require('node:assert/strict');
const {videoSpeech,videoAt,VIDEO_LOOP_REPEAT_MAX,VIDEO_LOOP_NEUTRAL,VIDEO_FIT_RATE}=require('../web/avatar-core.js');
const graph=require('../avatar/rose/videos/videos.json');

// 同じキーフレームのしゃべり待ちは続けて VIDEO_LOOP_REPEAT_MAX 本まで。長い待ちは別の身ぶりへ行って戻る道で埋める。
const poses=[...new Set(Object.values(graph.keyframes).map(tags=>tags[0]).filter(Boolean))];
const clipsOf=plan=>plan.map(s=>graph.clips[s.clip]);
const keyOf=tag=>Object.keys(graph.keyframes).find(k=>graph.keyframes[k].includes(tag));

function longestRepeat(plan){
  let run=0,most=0;
  for(const c of clipsOf(plan)){run=c.from===c.to?run+1:0;most=Math.max(most,run);}
  return most;
}
// プレイヤーと同じく videoSpeech で立て、止まらず・つながり・速さが範囲内で正面に戻ることを確かめる。
function plan(duration,cues){
  const {lead,plan}=videoSpeech(graph,cues,duration),name=JSON.stringify([duration,cues]);
  let at=graph.home,t=0;
  for(const s of plan){
    const clip=graph.clips[s.clip];
    assert.ok(!s.hold,`hold in ${name}`);
    assert.equal(clip.from,at,`broken path in ${name}`);
    assert.ok(Math.abs(s.start-t)<1e-5,`gap in ${name}`);
    for(let x=s.start;x<s.end;x+=.05){
      const r=videoAt(plan,x);
      assert.ok(r.rate>=VIDEO_FIT_RATE[0]-1e-9&&r.rate<=VIDEO_FIT_RATE[1]+1e-9,`rate ${r.rate} in ${name}`);
      assert.ok(r.time>=0&&r.time<=clip.duration+1e-3,`time in ${name}`);
    }
    at=clip.to;t=s.end;
  }
  assert.equal(at,graph.home,`not back home in ${name}`);
  assert.ok(t>=duration+lead-1e-6,`ends early in ${name}`);
  assert.ok(longestRepeat(plan)<=VIDEO_LOOP_REPEAT_MAX,`${longestRepeat(plan)} loops in a row in ${name}`);
  return plan;
}
// 行って戻る道の行き先（予定の身ぶりへの移動を除いた、行ってすぐ元へ戻る動画の行き先）。
function detours(p){
  const c=clipsOf(p),out=[];
  for(let i=0;i<c.length;i++){
    if(c[i].from===c[i].to)continue;
    let j=i+1;
    while(j<c.length&&c[j].from===c[j].to)j++;
    if(j<c.length&&c[j].to===c[i].from&&c[i].from!==graph.home)out.push(c[i].to);
    else if(j<c.length&&c[j].to===graph.home&&c[i].from===graph.home&&j<c.length-1)out.push(c[i].to);
  }
  return out;
}

test('real graph: never more than two speaking loops of one pose in a row',()=>{
  for(const d of [.6,2.5,4.16,6.5,8,10,12,15,20,30,45]){
    plan(d,[]);
    for(const g of poses)for(const anchor of [.26,d*.5])plan(d,[{gesture:g,anchor}]);
  }
  for(const a of poses)for(const b of poses)if(a!==b)plan(24,[{gesture:a,anchor:.26},{gesture:b,anchor:14}]);
});

test('short speech keeps its plain speaking loops',()=>{
  plan(4,[{gesture:'troubled',anchor:.22}]);
  plan(6.7,[{gesture:'shy',anchor:.22}]);
  const p=plan(6,[]);
  assert.ok(clipsOf(p).every(c=>c.from===graph.home&&c.to===graph.home));
});

test('a long interval uses all four spare gestures when they fit',()=>{
  const candidates=['think','hand_chest','emphasis','palm_up'];
  const shown=detours(plan(60,[{gesture:'smile',anchor:0,candidates}]));
  assert.deepEqual(new Set(shown.slice(0,4)),new Set(candidates.map(keyOf)));
});

test('long wait visits unused LLM candidates and alternates between them',()=>{
  const cues=[{gesture:'smile',anchor:.26,candidates:['shy','fist']}];
  for(const d of [20,30]){
    const shown=detours(plan(d,cues));
    assert.ok(shown.includes(keyOf('shy'))&&shown.includes(keyOf('fist')),`${d}: ${shown}`);
    shown.slice(1).forEach((k,i)=>assert.notEqual(k,shown[i],`${d}: ${shown}`));
  }
});

test('candidates survive the speech lead',()=>{
  const cues=[{gesture:'troubled',anchor:.26,candidates:['shy']}];
  assert.ok(videoSpeech(graph,cues,4.16).lead>0);
  assert.ok(detours(plan(30,cues)).includes(keyOf('shy')));
});

test('a candidate equal to the next scheduled gesture is not shown early',()=>{
  const cues=[{gesture:'smile',anchor:.26,candidates:['think']},{gesture:'think',anchor:14}];
  const actual=plan(24,cues),c=clipsOf(actual),arrive=c.findIndex(x=>x.from!==x.to&&x.to===keyOf('think'));
  assert.ok(arrive>0);
  // 予定の「考える」に着くまでに、考えるへ寄り道しない（最初に考えるへ向かう動画が予定の移動）。
  assert.equal(c[arrive].from,keyOf('smile'));
  const baseline=plan(24,[{gesture:'smile',anchor:.26},cues[1]]);
  const scheduled=baseline.find(s=>graph.clips[s.clip].to===keyOf('think'));
  assert.ok(Math.abs(actual[arrive].end-scheduled.end)<1e-5);
});

test('without candidates, long waits only visit explanatory poses or home',()=>{
  const neutral=new Set([graph.home,...VIDEO_LOOP_NEUTRAL.map(keyOf)]);
  for(const d of [20,30,45]){
    const shown=detours(plan(d,[]));
    assert.ok(shown.length>0,String(d));
    for(const k of shown)assert.ok(neutral.has(k),`${d}: ${k}`);
  }
  for(const g of poses)for(const k of detours(plan(30,[{gesture:g,anchor:.26}])))assert.ok(neutral.has(k),`${g}: ${k}`);
});

test('untagged speech finishes every detour before the end and ends on home loops',()=>{
  for(const d of [8,10,13.4,20,30,60]){
    const p=plan(d,[]),last=p.findLastIndex(s=>graph.clips[s.clip].from!==graph.clips[s.clip].to);
    if(last<0)continue;
    assert.ok(p[last].end<d-1e-6,`${d}: detour reaches the end`);
    assert.ok(p.slice(last+1).every(s=>graph.clips[s.clip].from===graph.home&&graph.clips[s.clip].to===graph.home));
  }
});
