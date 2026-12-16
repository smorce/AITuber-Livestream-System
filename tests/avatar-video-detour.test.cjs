const {test}=require('node:test');
const assert=require('node:assert/strict');
const {videoSpeech,videoPlan,videoLead,videoAt,VIDEO_LOOP_RATE,VIDEO_LOOP_REPEAT_MAX,VIDEO_LOOP_NEUTRAL,VIDEO_FIT_TRAVEL,VIDEO_FIT_RATE,VIDEO_FIT_EARLY,VIDEO_FIT_LATE}=require('../web/avatar-core.js');

// 実素材（avatar/rose/videos/videos.json）と同じ形の合成グラフ。15 キーフレーム（正面＋身ぶり14）、
// 全ての組に直通の動画（225本）＋各身ぶりのしゃべり待ちの2本目（14本）＝239本。
// しゃべり待ち 1.6〜2.6 秒・移る動画 1〜3 秒・2本目 2〜3 秒は、実素材の尺の範囲に合わせた。
// 実素材が無い環境でも、長い待ちの寄り道（予備の身ぶり）と繰り返しの上限を確かめるために使う。
const poses=['smile','troubled','shy','think','palm_up','hand_chest','emphasis','surprised','deny','wave','thanks','nod','fist','tilt'];
const names=['正面',...poses];
function makeGraph(){
  let seed=1;const rnd=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
  const round=x=>Math.round(x*100)/100;
  const clips=[];
  for(const from of names)for(const to of names){
    const loop=from===to,sp=loop?round(1.6+rnd()*1.0):round(1.0+rnd()*2.0);
    const inS=round(rnd()*.9),tail=round(.4+rnd()*.5);
    clips.push({from,to,file:`${from}-${to}.mp4`,duration:round(inS+sp+tail),fps:24,in:inS,out:round(inS+sp)});
  }
  for(const p of poses){
    const sp=round(2.0+rnd()*1.0),inS=round(rnd()*.9);
    clips.push({from:p,to:p,file:`${p}-${p}-long.mp4`,duration:round(inS+sp+.5),fps:24,in:inS,out:round(inS+sp)});
  }
  const keyframes={};for(const n of names)keyframes[n]=n==='正面'?[]:[n];
  return {home:'正面',keyframes,clips};
}
const graph=makeGraph();
const span=c=>(c.out??c.duration)-(c.in??0);
const keyOf=tag=>Object.keys(graph.keyframes).find(k=>graph.keyframes[k].includes(tag));
const isLoop=s=>graph.clips[s.clip].from===graph.clips[s.clip].to;
const plan=(duration,cues)=>videoSpeech(graph,cues,duration).plan;
const nickname=JSON.stringify;

function longestRepeat(p){
  let run=0,most=0;
  for(const s of p){run=isLoop(s)?run+1:0;most=Math.max(most,run);}
  return most;
}
// 行って戻る道の行き先（予定の身ぶりへの移動を除いた、行ってすぐ元へ戻る動画の行き先）。
function detours(p){
  const c=p.map(s=>graph.clips[s.clip]),out=[];
  for(let i=0;i<c.length;i++){
    if(c[i].from===c[i].to)continue;
    let j=i+1;
    while(j<c.length&&c[j].from===c[j].to)j++;
    if(j<c.length&&c[j].to===c[i].from&&c[i].from!==graph.home)out.push(c[i].to);
    else if(j<c.length&&c[j].to===graph.home&&c[i].from===graph.home&&j<c.length-1)out.push(c[i].to);
  }
  return out;
}

test('実素材と同じ形の合成グラフでも、同じしゃべり待ちを3本以上続けない',()=>{
  assert.equal(graph.clips.length,239);
  assert.equal(Object.keys(graph.keyframes).length,15);
  for(const d of [.6,2.5,4.16,6.5,8,12,20,30,45]){
    assert.ok(longestRepeat(plan(d,[]))<=VIDEO_LOOP_REPEAT_MAX,`none ${d}`);
    for(const g of poses)for(const anchor of [.26,d*.5]){
      const p=plan(d,[{gesture:g,anchor}]);
      assert.ok(longestRepeat(p)<=VIDEO_LOOP_REPEAT_MAX,`${nickname([d,g,anchor])}: ${longestRepeat(p)}`);
    }
  }
  for(const a of poses.slice(0,6))for(const b of poses.slice(0,6))if(a!==b){
    const p=plan(24,[{gesture:a,anchor:.26},{gesture:b,anchor:14}]);
    assert.ok(longestRepeat(p)<=VIDEO_LOOP_REPEAT_MAX,`pair ${a}/${b}: ${longestRepeat(p)}`);
  }
});

test('長い待ちでは、4種類の予備の身ぶりを順に使う',()=>{
  const candidates=['think','hand_chest','emphasis','palm_up'];
  const shown=detours(plan(60,[{gesture:'smile',anchor:0,candidates}]));
  assert.deepEqual(new Set(shown.slice(0,4)),new Set(candidates.map(keyOf)));
});

test('離れた位置の3〜6種類の身ぶりは、予備の身ぶりを挟んでも順番に再生する',()=>{
  const gestures=['palm_up','think','surprised','hand_chest','emphasis','smile'];
  for(let n=3;n<=gestures.length;n++){
    const cues=gestures.slice(0,n).map((gesture,i)=>({gesture,anchor:.2+5*i}));
    const lead=videoLead(graph,cues,n*5);
    const p=videoPlan(graph,n*5+lead,cues.map(c=>({...c,anchor:c.anchor+lead})));
    const scheduled=new Set(gestures.slice(0,n)),order=[];
    for(const s of p){
      const c=graph.clips[s.clip];
      if(isLoop(s)||c.to===graph.home)continue;
      const tag=graph.keyframes[c.to][0];
      if(scheduled.has(tag)){if(!order.includes(tag))order.push(tag);}
      else assert.ok(graph.keyframes[c.to].some(t=>VIDEO_LOOP_NEUTRAL.includes(t)),`unexpected ${tag}`);
    }
    assert.deepEqual(order,gestures.slice(0,n),`n=${n}`);
    // 予定の身ぶりは言葉の近く（−VIDEO_FIT_EARLY〜+VIDEO_FIT_LATE 秒）に着く。
    for(const cue of cues){
      const key=keyOf(cue.gesture),arrive=p.find(s=>graph.clips[s.clip].to===key&&graph.clips[s.clip].from!==key);
      assert.ok(arrive,`missing ${cue.gesture}`);
      assert.ok(arrive.end>=cue.anchor+lead-VIDEO_FIT_EARLY-1e-6&&arrive.end<=cue.anchor+lead+VIDEO_FIT_LATE+1e-6,`late ${cue.gesture} ${arrive.end}`);
    }
  }
});

test('予備の身ぶりへ行って戻る道でも、しゃべり待ちは1.0倍（端数は移る動画が吸収する）',()=>{
  // 30秒を超える待ちは、行って戻る道の探し方が大きくなりすぎるため変更前の速さで埋める（VIDEO_LOOP_DETOUR_MAX）。
  // ここは普通の待ち（20秒）で、予備の身ぶりを使って1.0を保つことを確かめる。
  const candidates=['think','hand_chest','emphasis','palm_up'];
  const p=plan(20,[{gesture:'smile',anchor:0,candidates}]);
  const loops=p.filter(isLoop);
  assert.ok(loops.length>0);
  const inBand=loops.filter(s=>s.rate>=VIDEO_LOOP_RATE[0]-1e-9&&s.rate<=VIDEO_LOOP_RATE[1]+1e-9);
  assert.equal(inBand.length,loops.length,'loop outside VIDEO_LOOP_RATE');
  assert.ok(loops.filter(s=>Math.abs(s.rate-1)<1e-9).length/loops.length>=.5,'few loops at exactly 1.0');
  // 行って戻る道の移る動画（正面への戻りを除く）は VIDEO_FIT_TRAVEL の間で端数を吸収する。
  for(const s of p){
    const c=graph.clips[s.clip];
    if(isLoop(s)||c.to===graph.home||c.from===graph.home)continue;
    const average=span(c)/(s.end-s.start);
    assert.ok(average>=VIDEO_FIT_TRAVEL[0]-1e-9&&average<=VIDEO_FIT_TRAVEL[1]+1e-9,`detour move ${average}`);
  }
  // 予定の時刻の速さも VIDEO_FIT_RATE の範囲内。
  for(let t=0;t<p.at(-1).end;t+=.05){
    const r=videoAt(p,t).rate;
    assert.ok(r>=VIDEO_FIT_RATE[0]-1e-9&&r<=VIDEO_FIT_RATE[1]+1e-9,`rate ${r}`);
  }
});
