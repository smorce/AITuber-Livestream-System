// しゃべり待ち（同じキーフレームに戻る動画）の速さ：整数回の繰り返しで 1.0 倍（元動画と同じ速さ）にし、
// 端数は移る動画の速さ・着く時刻・余韻で吸収する。1.0 で収まる並びが無い待ちは、予備の身ぶりへ行って戻る道で
// 1.0 を保つ。それも収まらず同じしゃべり待ちが3回以上続く場合だけ、旧来の速さ（VIDEO_LOOP_RATE_WIDE）へ戻す。
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {videoSpeech,videoAt,videoLead,VIDEO_LOOP_RATE,VIDEO_LOOP_REPEAT_MAX,VIDEO_FIT_TRAVEL,VIDEO_FIT_TAILS,VIDEO_FIT_EARLY,VIDEO_FIT_LATE,VIDEO_FIT_RETURN}=require('../web/avatar-core.js');

// 実際の素材と同じ形（in/out 付き、全キーフレームにしゃべり待ち動画あり）の合成グラフ。
const clips=[
 {from:'正面',to:'正面',duration:5,fps:24,in:.8,out:4},
 {from:'正面',to:'A',duration:2.5,fps:24,out:2.3},{from:'A',to:'正面',duration:2.5,fps:24},
 {from:'A',to:'A',duration:2.3,fps:24,in:.4,out:2},{from:'A',to:'A',duration:4.4,fps:24,in:.45,out:3.2},
 {from:'正面',to:'B',duration:2,fps:24},{from:'B',to:'正面',duration:2.2,fps:24},
 {from:'A',to:'B',duration:2.4,fps:24},{from:'B',to:'A',duration:2.1,fps:24},
 {from:'B',to:'B',duration:3,fps:24,in:.3,out:2.6},
 // 予備の身ぶり（長い待ちで行って戻る道に使う）。実素材の VIDEO_LOOP_NEUTRAL と同じ位置づけ。
 {from:'正面',to:'palm_up',duration:2.1,fps:24,out:1.5},{from:'palm_up',to:'正面',duration:2,fps:24,out:1.5},
 {from:'A',to:'palm_up',duration:1.9,fps:24,out:1.5},{from:'palm_up',to:'A',duration:2,fps:24,out:1.5},
 {from:'B',to:'palm_up',duration:1.7,fps:24,out:1.5},{from:'palm_up',to:'B',duration:1.6,fps:24,out:1.5},
 {from:'palm_up',to:'palm_up',duration:3.3,fps:24,in:.5,out:2.7},
 {from:'palm_up',to:'palm_up',duration:4.4,fps:24,in:.8,out:4},
];
const graph={home:'正面',keyframes:{'正面':[],'A':['a'],'B':['b'],'palm_up':['palm_up']},clips};
const span=c=>((c.out??c.duration)-(c.in??0));
// 代表ケース：発話長 0.6〜20 秒、身ぶり 0〜2 個（短文・標準・長文を含む）。
function cases(){
 const out=[];
 for(const d of [.6,1.5,2.5,3.4,4.16,5,6.5,8,12,20]){
  out.push([d,[]]);
  for(const g of ['a','b'])out.push([d,[{gesture:g,anchor:.26}]],[d,[{gesture:g,anchor:d*.48}]]);
  out.push([d,[{gesture:'a',anchor:.26},{gesture:'b',anchor:d*.5}]],[d,[{gesture:'b',anchor:.26},{gesture:'a',anchor:d*.5}]]);
 }
 return out;
}
const isLoop=s=>clips[s.clip].from===clips[s.clip].to;
const kind=s=>isLoop(s)?'loop':clips[s.clip].to===graph.home?'ret':'move';

function measure(){
 const data={loop:[],move:[],ret:[],all:[]},loopPieces=[];
 for(const [d,cues] of cases()){
  const {lead,plan}=videoSpeech(graph,cues,d);
  const end=plan.at(-1).end;
  for(let t=0;t<end;t+=1/60){
   const s=plan.find(p=>t<p.end)??plan.at(-1),rate=videoAt(plan,t).rate;
   data[kind(s)].push(rate);data.all.push(rate);
  }
  for(const s of plan)if(isLoop(s))loopPieces.push({rate:s.rate,time:s.end-s.start});
 }
 return {data,loopPieces};
}
const ratio=(ok,total)=>ok/total;

test('しゃべり待ちは整数回で 1.0 倍。1.0 未満で流れる時間が大きく減る',()=>{
 const {data,loopPieces}=measure(),loopTime=loopPieces.reduce((a,p)=>a+p.time,0);
 // 1.0 倍（元動画と同じ速さ）で流れる区間が大半。±5%（VIDEO_LOOP_RATE）を超えるのは、
 // 1.0 で収まらず予備の身ぶりでも埋められない待ち（変更前の速さへ戻す）だけ。
 assert.deepEqual(VIDEO_LOOP_RATE,[.95,1.05]);
 const inBand=loopPieces.filter(p=>p.rate>=VIDEO_LOOP_RATE[0]-1e-9&&p.rate<=VIDEO_LOOP_RATE[1]+1e-9);
 const exact=loopPieces.filter(p=>Math.abs(p.rate-1)<1e-9);
 // 1.0 で収まらない待ちは、予備の身ぶりへ行って戻る道で 1.0 を保つ。それも収まらない発話だけ旧来の速さへ戻すので、
 // この小さなグラフでも ±5% の外（旧来の 0.8〜0.95）が少し残る。目安は 85% 以上。
 assert.ok(ratio(inBand.reduce((a,p)=>a+p.time,0),loopTime)>=.85,`±5% の時間 ${ratio(inBand.reduce((a,p)=>a+p.time,0),loopTime)}`);
 assert.ok(ratio(exact.reduce((a,p)=>a+p.time,0),loopTime)>=.85,`1.0 倍ちょうどの時間 ${ratio(exact.reduce((a,p)=>a+p.time,0),loopTime)}`);
 // 変更前（docs 29-32 章の計測）はしゃべり待ちの 38.1% が 1.0 倍未満、最小 0.701 倍だった。
 const slow=ratio(data.loop.filter(r=>r<1-1e-9).length,data.loop.length);
 const verySlow=ratio(data.loop.filter(r=>r<VIDEO_LOOP_RATE[0]-1e-9).length,data.loop.length);
 assert.ok(slow<.1,`しゃべり待ちの 1.0 倍未満 ${slow}`);
 assert.ok(verySlow<.1,`しゃべり待ちの 0.95 倍未満 ${verySlow}`);
 // 全体としても、変更前（28.7% が 1.0 倍未満・平均 1.040）より遅くならない。
 assert.ok(ratio(data.all.filter(r=>r<1-1e-9).length,data.all.length)<.23);
 assert.ok(data.all.reduce((a,r)=>a+r,0)/data.all.length>=1.03);
 // 移る動画は VIDEO_FIT_TRAVEL の間で端数を吸収する（区間の平均で見る。瞬間の速さは境目の加減速で少し外れてよい）。
 for(const [d,cues] of cases()){
  const {plan}=videoSpeech(graph,cues,d);
  for(const s of plan)if(kind(s)==='move'){
   const average=span(clips[s.clip])/(s.end-s.start);
   assert.ok(average>=VIDEO_FIT_TRAVEL[0]-1e-9&&average<=VIDEO_FIT_TRAVEL[1]+1e-9,`move ${average} ${d}`);
  }
 }
});

test('しゃべり待ちの区間は端から端まで同じ速さ（加減速は移る動画の中で済ませる）',()=>{
 const {plan}=videoSpeech(graph,[{gesture:'a',anchor:.26}],6.5);
 const loops=plan.filter(isLoop);
 // 3本のしゃべり待ちを 1.0 倍で流すと余韻の時間を超えるため、予備の身ぶり（palm_up）へ行って戻る道を挟む。
 assert.equal(loops.length,1);
 for(const s of loops){
  assert.ok(Math.abs(s.rate-1)<1e-9);
  // 区間の中のどの瞬間も 1.0 倍（境目の加減速で 1.0 から外れない）。
  for(const t of [s.start+1e-6,(s.start+s.end)/2,s.end-1e-6])assert.ok(Math.abs(videoAt(plan,t).rate-1)<1e-6,`rate ${videoAt(plan,t).rate} at ${t}`);
 }
 assert.ok(plan.some(s=>clips[s.clip].from==='A'&&clips[s.clip].to==='palm_up'),'no spare gesture');
 // 同じキーフレームのしゃべり待ちが3本以上続かない（予備の身ぶりへ行って戻る道で区切る）。
 let run=0;
 for(const s of plan){run=isLoop(s)?run+1:0;assert.ok(run<=VIDEO_LOOP_REPEAT_MAX,`${run} loops in a row`);}
 // 境目の速さは両側で同じ（跳ばない）。1.0 との差は、隣の移る動画の中で吸収している。
 for(const seam of [loops[0].start,loops.at(-1).end]){
  const before=videoAt(plan,seam-1e-7).rate,after=videoAt(plan,seam+1e-7).rate;
  assert.ok(Math.abs(before-after)<1e-4,`jump ${before} -> ${after}`);
 }
 const entry=plan[0];
 assert.ok(entry.rate>1.05,'入り（移る動画）が端数を吸収する');
});

test('余韻の範囲・発話の長さ・止まりの数は変えない',()=>{
 for(const [d,cues] of cases()){
  const {lead,plan}=videoSpeech(graph,cues,d),duration=d+lead;
  assert.equal(plan.filter(s=>s.hold).length,0,'hold を増やさない');
  assert.equal(plan[0].start,0);
  for(let i=1;i<plan.length;i++)assert.ok(Math.abs(plan[i].start-plan[i-1].end)<1e-9);
  // 話し終わりより前に戻り始めない。戻り始めは余韻の時間（VIDEO_FIT_TAILS）に入れる。
  const back=plan.at(-1);
  if(clips[back.clip].to===graph.home&&clips[back.clip].from!==graph.home){
   const tail=back.start-duration;
   assert.ok(back.start>=duration-1e-9&&tail>=VIDEO_FIT_TAILS[0]-1e-6&&tail<=VIDEO_FIT_TAILS[1]+1e-6,`tail ${tail} ${d}`);
   assert.ok(back.end>=duration);
  }
  // 発話の映像の長さは、余韻＋戻り動画（VIDEO_FIT_RETURN 倍）の範囲を超えない。
  const backSpan=clips[back.clip].to===graph.home&&clips[back.clip].from!==graph.home?span(clips[back.clip])/VIDEO_FIT_RETURN:0;
  assert.ok(duration-1e-6<=plan.at(-1).end&&plan.at(-1).end<=duration+VIDEO_FIT_TAILS[1]+backSpan+1e-6);
 }
 // 代表的な発話では、指定した身ぶりのキーフレームにちゃんと着く（身ぶりを落とさない）。
 const reach=(d,cues)=>{
  const {lead,plan}=videoSpeech(graph,cues,d);
  return cues.every(cue=>{
   const tag=Object.entries(graph.keyframes).find(([,tags])=>tags.includes(cue.gesture))?.[0];
   const arrives=plan.filter(s=>clips[s.clip].to===tag&&clips[s.clip].from!==tag);
   if(!arrives.length)return false;
   const at=arrives[0].end,anchor=cue.anchor+lead;
   return at>=anchor-VIDEO_FIT_EARLY-1e-6&&at<=anchor+VIDEO_FIT_LATE+1e-6;
  });
 };
 assert.ok(reach(6.5,[{gesture:'a',anchor:.26}]));
 assert.ok(reach(12,[{gesture:'a',anchor:.26},{gesture:'b',anchor:6}]));
 assert.ok(reach(8,[{gesture:'b',anchor:.26},{gesture:'a',anchor:4}]));
});

test('身ぶりの先行の長さ（音声の遅らせ）は変えない',()=>{
 for(const [d,cues] of cases())assert.equal(videoSpeech(graph,cues,d).lead,videoLead(graph,cues,d));
});
