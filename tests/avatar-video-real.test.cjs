const {test}=require('node:test');
const assert=require('node:assert/strict');
const {videoPlan,videoAt,videoLead,videoSpeech,videoSlots,VIDEO_LOOP_NEUTRAL,VIDEO_FIT_TAILS,VIDEO_FIT_RATE}=require('../web/avatar-core.js');
const graph=require('../avatar/rose/videos/videos.json');

// 実際のアバターの動画グラフで、どの身ぶり・長さでも止まらず・跳ばず・つながり、余韻の時間に戻り始めることを確かめる。
const poses=[...new Set(Object.values(graph.keyframes).map(tags=>tags[0]).filter(Boolean))];
const DURATIONS=[.6,1.5,2.5,3.4,4.16,5,6.5,8,12,20];

// 発話の長さ duration・タグ cues の予定を、プレイヤーと同じく lead 秒前から立てて調べる。
function check(duration,cues){
  const lead=videoLead(graph,cues,duration),end=duration+lead;
  const plan=videoPlan(graph,end,cues.map(c=>({...c,anchor:c.anchor+lead})));
  const name=JSON.stringify([duration,cues.map(c=>c.gesture)]);
  assert.equal(plan[0].start,0,name);
  assert.ok(plan.at(-1).end>=end-1e-6,name);
  let at=graph.home;
  plan.forEach((s,i)=>{
    const clip=graph.clips[s.clip];
    assert.ok(!s.hold,`hold in ${name}`);
    assert.equal(clip.from,at,`broken path in ${name}`);
    at=clip.to;
    if(i){
      const x=plan[i-1].end;
      assert.ok(Math.abs(s.start-x)<1e-5,name);
      assert.ok(Math.abs(videoAt(plan,x-1e-7).rate-videoAt(plan,x+1e-7).rate)<=.01,`rate jump in ${name}`);
    }
    for(let t=s.start;t<s.end;t+=.04){
      const r=videoAt(plan,t);
      assert.ok(r.time>=0&&r.time<=clip.duration+1e-3,name);
      assert.ok(r.rate>=VIDEO_FIT_RATE[0]-1e-9&&r.rate<=VIDEO_FIT_RATE[1]+1e-9,`rate ${r.rate} in ${name}`);
    }
  });
  assert.equal(at,graph.home,`not back home in ${name}`);
  const back=plan.at(-1),gestured=plan.some(s=>graph.clips[s.clip].to!==graph.home);
  if(cues.length&&duration>=4.16)assert.ok(gestured,`ignored gesture in ${name}`);
  if(graph.clips[back.clip].from!==graph.home){
    const tail=back.start-end;
    assert.ok(tail>=VIDEO_FIT_TAILS[0]-1e-6&&tail<=VIDEO_FIT_TAILS[1]+1e-6,`tail ${tail} in ${name}`);
  }
  return {plan,end,gestured};
}

test('real graph has every pose reachable with a speaking loop',()=>{
  // 15 のキーフレーム＝正面（待機）＋身ぶり 14。
  assert.equal(Object.keys(graph.keyframes).length,15);
  assert.equal(poses.length,14);
  for(const k of Object.keys(graph.keyframes))assert.ok(graph.clips.some(c=>c.from===k&&c.to===k),k);
});

test('real graph: no gesture and every single gesture at every duration',()=>{
  for(const d of DURATIONS){
    check(d,[]);
    for(const g of poses){check(d,[{gesture:g,anchor:.26}]);check(d,[{gesture:g,anchor:d*.48}]);}
  }
});

test('real graph: every pair of gestures',()=>{
  for(const d of [4.16,8,12,20])for(const a of poses)for(const b of poses)if(a!==b)check(d,[{gesture:a,anchor:.26},{gesture:b,anchor:d*.5}]);
});

test('長い説明では、離れた位置に指定された3〜6種類の身ぶりを順番に再生する',()=>{
  const gestures=['palm_up','think','surprised','hand_chest','emphasis','smile'];
  for(let n=3;n<=gestures.length;n++){
    const cues=gestures.slice(0,n).map((gesture,i)=>({gesture,anchor:.2+5*i}));
    const {plan}=check(n*5,cues);
    const shown=plan.map(s=>graph.clips[s.clip])
      .filter(c=>c.from!==c.to&&c.to!==graph.home);
    // 2026-12-16: しゃべり待ちを 1.0 倍で流すため、待ちが長いと予備の身ぶり（VIDEO_LOOP_NEUTRAL）へ
    // 行って戻る道を挟む（同じしゃべり待ちを3本以上続けないため）。予定の身ぶりは、最初に出る順番が
    // 指定どおりで、どれも省かれないことを確かめる（予定の後の寄り道は、予備の身ぶりだけ許す）。
    const scheduled=new Set(gestures.slice(0,n));
    const order=[];
    for(const c of shown){
      const tag=graph.keyframes[c.to][0];
      if(scheduled.has(tag)){if(!order.includes(tag))order.push(tag);}
      else assert.ok(graph.keyframes[c.to].some(t=>VIDEO_LOOP_NEUTRAL.includes(t)),`unexpected ${tag}`);
    }
    assert.deepEqual(order,gestures.slice(0,n));
  }
});

// 入りが長い身ぶりは、最後のしゃべり待ちを少し速めてでも余韻の時間に戻り始める（省かない）。
test('real graph: slow entry gesture right after start is kept with a tail in range',()=>{
  for(const g of poses){
    const {gestured}=check(4.16,[{gesture:g,anchor:.26}]);
    assert.ok(gestured,g);
  }
});

// 身ぶりがすべて省かれたら、話し始めは遅らせず、元の長さで待機だけの予定にする。
test('real graph: no lead when every gesture is skipped',()=>{
  const cues=[{gesture:'think',anchor:.72}],speech=videoSpeech(graph,cues,1.5);
  assert.equal(videoLead(graph,cues,1.5),1);
  assert.equal(speech.lead,0);
  assert.deepEqual(speech.plan,videoSlots(videoPlan(graph,1.5,cues)));
  assert.ok(speech.plan.every(s=>graph.clips[s.clip].to===graph.home));
  // 身ぶりが残る発話は、遅らせた予定のまま。
  const kept=[{gesture:'troubled',anchor:.26}],lead=videoLead(graph,kept,4.16);
  assert.ok(lead>0);
  assert.deepEqual(videoSpeech(graph,kept,4.16),{lead,plan:videoSlots(videoPlan(graph,4.16+lead,kept.map(c=>({...c,anchor:c.anchor+lead}))))});
  // どの発話でも、遅らせるのは身ぶりがあるときだけ。
  for(const d of DURATIONS)for(const g of poses)for(const anchor of [.26,d*.48]){
    const s=videoSpeech(graph,[{gesture:g,anchor}],d);
    if(s.lead>0)assert.ok(s.plan.some(x=>graph.clips[x.clip].to!==graph.home),`${g} ${d} ${anchor}`);
  }
});

// 短い発話で余韻の時間に戻り始められない身ぶりは、早すぎる戻りにせず省く。
test('real graph: short speech never returns before the tail window',()=>{
  for(const g of poses)for(const anchor of [.26,.72])check(1.5,[{gesture:g,anchor}]);
});
