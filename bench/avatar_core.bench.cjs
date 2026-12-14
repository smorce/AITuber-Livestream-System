'use strict';
// web/avatar-core.js の計測（リポジトリ直下から `node bench/avatar_core.bench.cjs`）。
// 合成音声（固定seed）と実データ avatar/rose/videos/videos.json だけを使う。ネットワーク・GPU・node_modules は不要。
// BENCH_QUICK=1 で短い構成だけを測る（20秒以内）。AVATAR_CORE=<path> で別の実装（例：改修前）を測れる。
// 標準出力の最後の1行は {"area":"avatar-core","metrics":{...}}。
const path=require('path');
const ROOT=path.join(__dirname,'..');
const QUICK=process.env.BENCH_QUICK==='1';

function rng(seed){
  let a=seed>>>0;
  return ()=>{a=(a+0x6D2B79F5)>>>0;let t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return ((t^(t>>>14))>>>0)/4294967296;};
}
// 母音の手本に近い2つのフォルマントを持つ有声音の音節と、無音・小さな雑音の間を並べた合成音声。
const FORMANTS=[[800,1200],[300,2300],[350,1300],[500,1900],[500,800]];
function synthVoice(rate,seconds,seed=1){
  const r=rng(seed),len=Math.round(rate*seconds),out=new Float32Array(len);
  let t=0;
  while(t<len){
    if(r()<.15){const n=Math.round(rate*(.1+r()*.4));for(let k=0;k<n&&t+k<len;k++)out[t+k]=(r()-.5)*.002;t+=n;continue;}
    const dur=Math.round(rate*(.08+r()*.25)),[f1,f2]=FORMANTS[Math.floor(r()*5)],f0=110+r()*140,amp=.02+r()*.3;
    const gains=[];
    for(let h=1;h*f0<3500;h++){const f=h*f0;gains.push(Math.exp(-(((f-f1)/150)**2))+.7*Math.exp(-(((f-f2)/200)**2))+.02);}
    for(let k=0;k<dur&&t+k<len;k++){
      const w=2*Math.PI*f0*k/rate;let s=0;
      for(let h=0;h<gains.length;h++)s+=gains[h]*Math.sin(w*(h+1));
      out[t+k]=amp*Math.sin(Math.PI*k/dur)*s/4;
    }
    t+=dur;
  }
  return out;
}
const voices=new Map();
function speechChannels(rate,seconds,channels,seed=1){
  const key=rate+'/'+seconds+'/'+seed;
  if(!voices.has(key))voices.set(key,synthVoice(rate,seconds,seed));
  const left=voices.get(key);
  if(channels===1)return [left];
  const r=rng(seed+99),right=new Float32Array(left.length);
  for(let i=0;i<left.length;i++)right[i]=left[i]*.8+(r()-.5)*.001;
  return [left,right];
}
function loadGraph(){
  return JSON.parse(require('fs').readFileSync(path.join(ROOT,'avatar/rose/videos/videos.json'),'utf8'));
}
const GESTURES=['wave','deny','palm_up','emphasis','hand_chest','shrug','think','fist','thanks','cross_arms','shy','surprised','troubled','smile'];
// 身ぶり count 個を duration 秒の発話に散らす（候補 candidates 付き）。
function cuesFor(count,duration,seed=3){
  const r=rng(seed),out=[];
  for(let i=0;i<count;i++){
    const anchor=Math.round((.3+r()*(duration-1))*1000)/1000;
    out.push({gesture:GESTURES[Math.floor(r()*GESTURES.length)],anchor,candidates:[GESTURES[Math.floor(r()*GESTURES.length)],GESTURES[Math.floor(r()*GESTURES.length)]]});
  }
  return out;
}
function speechOf(core,rate,seconds,channels){
  const ch=speechChannels(rate,seconds,channels),{shapes,openings}=core.mouthTrack(ch,rate);
  return {shapes,openings,jaw:core.jawTrack(shapes,openings),duration:seconds,mouthLead:.05,lead:0};
}

// ---- 計測 ----
let sink=0;
function median(a){const s=[...a].sort((x,y)=>x-y);return s[s.length>>1];}
// fn を reps 回測り、中央値（ms）。setup は計測外。最初の warmup 回は試すだけで結果に含めない。
function timeMs(fn,reps,setup,warmup=0){
  const out=[];
  for(let w=0;w<warmup;w++)sink+=+!!fn(setup?setup():undefined);
  for(let r=0;r<reps;r++){
    const arg=setup?setup():undefined;
    const t0=process.hrtime.bigint();sink+=+!!fn(arg);out.push(Number(process.hrtime.bigint()-t0)/1e6);
  }
  return median(out);
}
// 1回あたりのµs（calls 回の呼び出しを reps 回測った中央値）。
function perCallUs(fn,calls,reps){
  return timeMs(()=>{for(let i=0;i<calls;i++)sink+=+!!fn(i);return 1;},reps)*1000/calls;
}
const round=x=>Math.round(x*1000)/1000;

function heapChild(corePath){
  // node --expose-gc で、全クリップの steadyFrames（mouthPoseAt の初回）が増やすヒープ量を測る。
  // 型付き配列の中身は V8 のヒープの外（arrayBuffers）に置かれるので、heapUsed と合わせて数える。
  const core=require(corePath),graph=loadGraph();
  global.gc();global.gc();
  const used=()=>{const m=process.memoryUsage();return m.heapUsed+m.arrayBuffers;},before=used();
  for(const clip of graph.clips)sink+=core.mouthPoseAt(clip,0).x;
  global.gc();global.gc();
  const after=used();
  sink+=graph.clips.length;
  return (after-before)/1048576;
}
function heapMB(corePath){
  const {spawnSync}=require('child_process'),runs=[];
  for(let k=0;k<3;k++){
    const r=spawnSync(process.execPath,['--expose-gc',__filename],{env:{...process.env,AVATAR_CORE_HEAP:corePath},encoding:'utf8'});
    if(r.status!==0)throw new Error(r.stderr);
    runs.push(+r.stdout.trim().split('\n').pop());
  }
  return median(runs);
}

function main(){
  const corePath=process.env.AVATAR_CORE?path.resolve(process.env.AVATAR_CORE):path.join(ROOT,'web/avatar-core.js');
  const core=require(corePath),metrics={},put=(name,value,unit)=>{metrics[name]={value:round(value),unit,better:'lower'};console.log(name.padEnd(44),round(value),unit);};
  const reps=QUICK?5:7;
  console.log('core:',path.relative(ROOT,corePath),QUICK?'(quick)':'');

  // (a) 発話開始時の口の計算
  const configs=[];
  for(const rate of [24000,48000])for(const seconds of QUICK?[10]:[10,30,60])for(const ch of [1,2])configs.push([rate,seconds,ch]);
  for(const [rate,seconds,ch] of configs){
    const channels=speechChannels(rate,seconds,ch),tag=`${rate/1000}k_${seconds}s_${ch===1?'mono':'stereo'}`;
    put(`mouthLevels_${tag}`,timeMs(()=>core.mouthLevels(channels,rate),reps),'ms');
    put(`mouthTrack_${tag}`,timeMs(()=>core.mouthTrack(channels,rate),reps),'ms');
  }
  {
    const rate=48000,voice=speechChannels(rate,10,1)[0],segs=[];
    for(let i=0;i<200;i++){const s=Math.round(i*rate/24);segs.push(voice.subarray(s,s+Math.round(rate*.04)));}
    put('vowelOf_48k_40ms',perCallUs(i=>core.vowelOf(segs[i%segs.length],rate),2000,reps),'us');
    const shapes=speechOf(core,48000,60,1).shapes;
    put('smoothShapes_60s',perCallUs(()=>core.smoothShapes(shapes),200,reps),'us');
  }

  // (b) 動画の予定（実データ）
  const graph=loadGraph(),keys=Object.keys(graph.keyframes);
  const clone=()=>graph.clips.map(c=>({from:c.from,to:c.to,duration:c.duration}));
  const allPairs=clips=>{for(const a of keys)for(const b of keys)sink+=core.videoRoute(clips,a,b)?.length??0;return 1;};
  put('videoRoute_all_pairs_cold',timeMs(allPairs,reps,clone),'ms');
  put('videoRoute_all_pairs_warm',timeMs(()=>allPairs(graph.clips),reps),'ms');
  for(const n of [1,5,20]){
    const cues=cuesFor(n,60);
    put(`videoLead_60s_${n}cues`,timeMs(()=>core.videoLead(graph,cues,60),reps),'ms');
    // 1プロセス内の最初の1〜2回は JIT が冷えて約45 msかかるため、2回のウォームアップを除く（docs/perf/README.md 第5便C）。
    put(`videoPlan_60s_${n}cues`,timeMs(()=>core.videoPlan(graph,60,cues),QUICK&&n===20?3:reps,undefined,2),'ms');
    if(!QUICK||n<20)put(`videoSpeech_60s_${n}cues`,timeMs(()=>core.videoSpeech(graph,cues,60),reps),'ms');
  }

  // (c) 口の位置の中央値（全クリップ）。キャッシュを効かせないよう、毎回 frames を複製する（複製は計測外）。
  const fresh=()=>graph.clips.map(c=>({fps:c.fps,frames:c.frames.map(f=>f.slice())}));
  put('steadyFrames_all_clips',timeMs(cs=>{for(const c of cs)sink+=core.mouthPoseAt(c,0).x;return 1;},reps,fresh),'ms');
  put('steadyFrames_heap_all_clips',heapMB(corePath),'MB');

  // (d) コマごとの関数（96fps・60秒の発話を順になめる）
  const speech=speechOf(core,48000,60,2),N=Math.round(60*96),ts=Float64Array.from({length:N},(_,i)=>i/96);
  const plan=core.videoSpeech(graph,cuesFor(5,60),60).plan,clip=graph.clips[0],fade={start:1,direction:'in'};
  const pose=core.mouthPoseAt(clip,.5);
  const calls=QUICK?N:N*4,r2=QUICK?5:7;
  const frame={
    mouthState:i=>core.mouthState(speech,ts[i%N]),
    mouthMixAt:i=>core.mouthMixAt(speech.shapes,ts[i%N]),
    openingAt:i=>core.openingAt(speech.openings,ts[i%N]),
    jawAt:i=>core.jawAt(speech.jaw,ts[i%N]),
    videoAt:i=>core.videoAt(plan,ts[i%N]),
    faceWeights:i=>core.faceWeights(graph.clips[i%graph.clips.length],(i%96)/96),
    breathAt:i=>core.breathAt(ts[i%N]),
    bodyMotion:i=>core.bodyMotion(ts[i%N]+100,ts[i%N],60),
    avatarOpacity:i=>core.avatarOpacity(fade,1+ts[i%N]/100),
    mouthPoseAt:i=>core.mouthPoseAt(clip,(i%220)/96),
    mouthMatrix:()=>core.mouthMatrix(pose,120,80),
  };
  for(const [name,fn] of Object.entries(frame))put(`${name}_per_call`,perCallUs(fn,calls,r2),'us');

  if(sink===42)console.log('');
  console.log(JSON.stringify({area:'avatar-core',metrics}));
}

module.exports={rng,synthVoice,speechChannels,loadGraph,cuesFor,speechOf,GESTURES};
if(require.main===module){
  if(process.env.AVATAR_CORE_HEAP)console.log(heapChild(process.env.AVATAR_CORE_HEAP));
  else main();
}
