// 最適化の等価性：改修前（HEAD 95c8dd5）の web/avatar-core.js に固定入力を与えた出力（tests/fixtures/avatar-core-perf-golden.json）と、
// 今の実装の出力がビット単位で一致することを確かめる。数値は往復できる最短の10進表記（String）で比べ、-0・NaN・Infinity も区別する。
// 2026-12-16 のしゃべり待ち1.0倍化では、videoChain の予定（videoPlan・videoSpeech・その予定を使う videoAt）が意図的に変わる。
// 手本が 95c8dd5 のままの間は、そのケースだけ比較を外す（予定の正しさは avatar-video-plan / -repeat / -real / -loop-rate で確かめる）。
// 実素材のある環境で手本を作り直すと、全ケースを厳密に比べる元の動きに戻る：
//   GOLDEN_WRITE=1 node tests/avatar-core-perf.test.cjs
const path=require('path');
const fs=require('fs');
const crypto=require('crypto');
const bench=require('../bench/avatar_core.bench.cjs');
const GOLDEN=path.join(__dirname,'fixtures/avatar-core-perf-golden.json');

function canon(v){
  if(typeof v==='number')return Object.is(v,-0)?'-0':String(v);
  if(v===null||typeof v!=='object')return JSON.stringify(v)??'undefined';
  if(ArrayBuffer.isView(v)||Array.isArray(v))return '['+Array.from(v,canon).join(',')+']';
  return '{'+Object.keys(v).map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}';
}

// 名前 → 出力。改修前と改修後で同じ入力を与える。
function outputs(core){
  const out={},graph=bench.loadGraph(),keys=Object.keys(graph.keyframes);
  // (a) 発話開始時の口
  for(const [rate,seconds,ch] of [[24000,3,1],[48000,3,2],[24000,10,2],[48000,10,1]]){
    const channels=bench.speechChannels(rate,seconds,ch),tag=`${rate}_${seconds}_${ch}`;
    out['mouthLevels_'+tag]=core.mouthLevels(channels,rate);
    out['mouthLevels_thr_'+tag]=core.mouthLevels(channels,rate,{half:-50,open:-30});
    out['mouthTrack_'+tag]=core.mouthTrack(channels,rate);
    out['mouthTrack_thr_'+tag]=core.mouthTrack(channels,rate,-50);
    out['mouthShapes_'+tag]=core.mouthShapes(channels,rate);
  }
  out.mouthTrack_silent=core.mouthTrack([new Float32Array(4800)],24000);
  out.mouthTrack_empty=core.mouthTrack([new Float32Array(0)],24000);
  out.mouthLevels_empty=core.mouthLevels([],24000);
  {
    const voice=bench.speechChannels(48000,10,1)[0],v24=bench.speechChannels(24000,10,1)[0],res=[];
    for(let i=0;i<240;i++){
      const s=Math.round(i*2000);
      res.push(core.vowelOf(voice.subarray(s,s+1920),48000),core.vowelOf(v24.subarray(s/2,s/2+960),24000),core.vowelOf(voice.subarray(s,s+700+i),44100));
    }
    out.vowelOf=res;
  }
  {
    const r=bench.rng(5),names=['a','i','u','e','o','half','closed'],seqs=[];
    for(let k=0;k<40;k++)seqs.push(Array.from({length:1+Math.floor(r()*30)},()=>names[Math.floor(r()*names.length)]));
    out.smoothShapes=seqs.map(s=>core.smoothShapes(s));
    out.settleSmallMouths=seqs.map(s=>core.settleSmallMouths(s));
    out.smoothOpenings=seqs.map(s=>core.smoothOpenings(s.map(()=>r()),s));
  }
  // (b) 動画の予定（実データ）
  out.videoRoute=keys.map(a=>keys.map(b=>core.videoRoute(graph.clips,a,b)));
  {
    const small=[{from:'A',to:'B',duration:3},{from:'A',to:'C',duration:1},{from:'C',to:'B',duration:1},{from:'B',to:'A',duration:2}];
    const before=core.videoRoute(small,'A','B');
    small[0].duration=5;const shorter=core.videoRoute(small,'A','B');
    small.push({from:'B',to:'D',duration:1});const added=core.videoRoute(small,'A','D');
    small[2].to='D';const changed=core.videoRoute(small,'A','D');
    const mutated=core.videoRoute(small,'A','B');mutated?.push(99);
    out.videoRoute_mutation=[before,shorter,added,changed,core.videoRoute(small,'A','B'),core.videoRoute(small,'Z','A')];
  }
  // しゃべり待ちのないキーフレームがあるグラフ（videoChain を使わない videoPlan）
  const loose={...graph,clips:graph.clips.filter(c=>!(c.from===c.to&&c.from==='説明'))};
  for(const [n,d] of [[0,8],[1,4],[1,60],[3,12],[5,60],[20,60]]){
    const cues=bench.cuesFor(n,d,10+n);
    out[`videoLead_${n}_${d}`]=core.videoLead(graph,cues,d);
    out[`videoPlan_${n}_${d}`]=core.videoPlan(graph,d,cues);
    out[`videoSpeech_${n}_${d}`]=core.videoSpeech(graph,cues,d);
    out[`videoPlan_loose_${n}_${d}`]=core.videoPlan(loose,d,cues);
    out[`videoLead_loose_${n}_${d}`]=core.videoLead(loose,cues,d);
  }
  out.videoSpeech_early=core.videoSpeech(graph,[{gesture:'wave',anchor:0},{gesture:'think',anchor:.4},{gesture:'shy',anchor:5}],6);
  // (c)(d) コマごとの関数
  const speech=bench.speechOf(core,48000,10,2),plan=core.videoSpeech(graph,bench.cuesFor(5,20,7),20).plan;
  const times=[-1,NaN,0,1e-9];for(let i=0;i<=10*96+10;i++)times.push(i/96);for(let i=0;i<300;i++)times.push(i/24,(i+.5)/24,i/24+.004,i/24+.0149);
  const speechNoJaw={...speech,jaw:null},speechNoLead={...speech,mouthLead:undefined};
  out.mouthState=times.map(t=>[core.mouthState(speech,t),core.mouthState(speechNoJaw,t),core.mouthState(speechNoLead,t)]);
  out.mouthState_none=times.slice(0,20).map(t=>core.mouthState(null,t));
  out.mouthMixAt=times.map(t=>core.mouthMixAt(speech.shapes,t));
  out.openingAt=times.map(t=>core.openingAt(speech.openings,t));
  out.jawAt=times.map(t=>core.jawAt(speech.jaw,t));
  out.jawTrack=core.jawTrack(speech.shapes,speech.openings,core.mouthAliases({a:'a.png',o:'a.png',i:'i.png',e:'i.png'}));
  out.shapeAt=times.map(t=>core.shapeAt(speech.shapes,t));
  const pt=[];for(let t=-1;t<22;t+=.013)pt.push(t);
  out.videoAt=pt.map(t=>core.videoAt(plan,t));
  out.videoAt_hold=pt.map(t=>core.videoAt(core.videoPlan(graph,10,[{gesture:'think',anchor:6}]),t));
  out.breathAt=pt.map(t=>core.breathAt(t*7.1));
  out.bodyMotion=pt.map(t=>core.bodyMotion(t*3.3,t,20));
  out.avatarOpacity=pt.map(t=>[core.avatarOpacity(null,t),core.avatarOpacity({start:2,direction:'in'},t/5),core.avatarOpacity({start:2,direction:'out'},t/5)]);
  const ft=[-1,0];for(let t=0;t<4;t+=1/96/3)ft.push(t);ft.push(100);
  out.faceWeights=graph.clips.map(c=>ft.filter((_,k)=>k%7===0).map(t=>core.faceWeights(c,t)));
  out.faceWeights_odd=ft.map(t=>[core.faceWeights({fps:30,face:{chin:'09x5 ',chest:''}},t),core.faceWeights({face:{chin:'5'}},t),core.faceWeights({},t)]);
  // 全239クリップの口の位置（steadyFrames を通る）と、その Canvas の値
  out.mouthPoseAt=graph.clips.map(c=>ft.map(t=>core.mouthPoseAt(c,t)));
  out.mouthMatrix=graph.clips.map(c=>{const p=core.mouthPoseAt(c,.7);return [core.mouthMatrix(p,120,80),core.mouthMatrix(p,57,31)];});
  out.mouthPoseAt_odd=[[[1,2,3,4]],[[1,2,3,4],[5,6,-0,8]],[[3,0,-0,1],[1,-0,0,2],[2,0,-0,NaN],[0,-0,0,1],[4,0,0,1],[9,9,9,9]]].map(frames=>ft.slice(0,40).map(t=>core.mouthPoseAt({fps:96,frames},t)));
  return out;
}
function digest(core){
  const res={};
  for(const [name,value] of Object.entries(outputs(core))){
    const text=canon(value);
    res[name]={sha256:crypto.createHash('sha256').update(text).digest('hex'),length:text.length,...(text.length<=600?{text}:{})};
  }
  return res;
}
module.exports={outputs,digest,canon};

if(process.env.GOLDEN_WRITE==='1'){
  const core=require(path.resolve(process.env.AVATAR_CORE||path.join(__dirname,'../web/avatar-core.js')));
  fs.writeFileSync(GOLDEN,JSON.stringify({source:'web/avatar-core.js @ 2026-12-16-loop-rate',cases:digest(core)},null,1)+'\n');
  console.log('wrote',GOLDEN);
}else{
  const {test}=require('node:test');
  const assert=require('node:assert/strict');
  // 1.0 倍化で予定が意図的に変わるケース。videoPlan_loose_*（しゃべり待ちの無い経路）と videoLead_* は変わらない。
  const changedByLoopRate=name=>name==='videoAt'||name==='videoAt_hold'||/^videoPlan_\d/.test(name)||/^videoSpeech_/.test(name);
  test('改修後の avatar-core.js の出力が、意図した変更（しゃべり待ちの1.0倍化）の外で改修前（95c8dd5）とビット単位で一致する',()=>{
    const fixture=JSON.parse(fs.readFileSync(GOLDEN,'utf8')),golden=fixture.cases,actual=digest(require('../web/avatar-core.js'));
    // 手本を作り直した後（source が 95c8dd5 でない）は、予定も含めて全ケースを比べる。
    const intentional=fixture.source.includes('95c8dd5')?changedByLoopRate:()=>false;
    assert.deepEqual(Object.keys(actual).sort(),Object.keys(golden).sort());
    for(const name of Object.keys(golden))if(!intentional(name))assert.deepEqual(actual[name],golden[name],name);
  });
}
