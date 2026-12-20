'use strict';
// 動画の読み込みを始める範囲（web/avatar-player.js の VIDEO_LOAD_AHEAD）の確認。
// 長い発話では予定に20本以上の再生器が出る。その全部に発話の準備で src を入れると、再生中の動画と
// 読み込み・復号を取り合い、readyState が 2 に落ちてコマが届かなくなる（docs/perf/2026-12-16-avatar-body-stall.md 42章）。
// ここでは素材を使わず、合成した動画の一覧とスタブの動画要素で、読み始める本数と時刻を数える。

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const {videoPreseeks}=require('../web/avatar-core.js');

const manifestUrl='https://avatar.test/manifest.json';
const manifest={size:{width:20,height:20},background:'background.png',videos:'videos/videos.json',
  faces:{neutral:{mouth:{x:0,y:0,width:10,height:10},mouths:{closed:'closed.png',half:'half.png',open:'open.png'}}},
  poses:{neutral:{face:'neutral'}}};

// 実素材と同じ形（正面＋身ぶり4）の合成グラフ。全ての組に直通の動画（25本）と、各身ぶりの長いしゃべり待ち（5本）。
const poses=['smile','think','palm_up','hand_chest','emphasis'];
const names=['front',...poses];
function makeGraph(){
  let seed=7;
  const rnd=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
  const round=x=>Math.round(x*100)/100;
  const clips=[];
  for(const from of names)for(const to of names){
    const loop=from===to,span=loop?round(1.6+rnd()*1.0):round(1.0+rnd()*2.0);
    const inS=round(rnd()*.9),tail=round(.4+rnd()*.5);
    clips.push({from,to,file:`${from}-${to}.mp4`,duration:round(inS+span+tail),fps:24,in:inS,out:round(inS+span)});
  }
  for(const p of poses){
    const span=round(2.0+rnd()*1.0),inS=round(rnd()*.9);
    clips.push({from:p,to:p,file:`${p}-${p}-long.mp4`,duration:round(inS+span+.5),fps:24,in:inS,out:round(inS+span)});
  }
  for(const clip of clips){
    const count=Math.ceil(clip.duration*24)+1;
    clip.frames=Array.from({length:count},(_,i)=>[10+i*.001,10,0,1]);
  }
  const keyframes={};
  for(const name of names)keyframes[name]=name==='front'?[]:[name];
  return {home:'front',keyframes,mouths:{closed:'closed.png',open:'open.png'},clips};
}
const graph=makeGraph();
const CUES=[{gesture:'smile',anchor:2},{gesture:'think',anchor:10},{gesture:'palm_up',anchor:18},
  {gesture:'hand_chest',anchor:26},{gesture:'emphasis',anchor:34}];
// web/avatar-player.js の VIDEO_LOAD_AHEAD と同じ値（ずれたら下のテストで気づく）。
const VIDEO_LOAD_AHEAD=4;

// 16kHz の合成音声（話す区間と黙る区間の繰り返し）。
function audio(seconds){
  const sampleRate=8000,samples=new Float32Array(Math.round(seconds*sampleRate));
  for(let i=0;i<samples.length;i++)samples[i]=Math.sin(2*Math.PI*180*i/sampleRate)*.2*(i%(sampleRate/2)<sampleRate/3);
  return {duration:samples.length/sampleRate,sampleRate,numberOfChannels:1,getChannelData:()=>samples};
}

// スタブの動画要素。src を入れた時刻（ミリ秒）と、要素ごとの src の代入回数を記録する。
function harness(){
  const state={now:0,srcs:[]};
  const videos=[];
  const document={createElement(type){
    if(type==='canvas'){
      const ctx={globalAlpha:1,globalCompositeOperation:'source-over',drawImage(){},setTransform(){},clearRect(){},
        translate(){},rotate(){},scale(){},fillRect(){},createRadialGradient(){return {addColorStop(){}};}};
      return {width:20,height:20,getContext:()=>ctx};
    }
    assert.equal(type,'video');
    const attributes={},listeners={};
    const element={id:'video:'+videos.length,currentTime:0,readyState:4,seeking:false,paused:true,playbackRate:1,
      addEventListener(name,fn){(listeners[name]??=[]).push(fn);},
      play(){this.paused=false;return Promise.resolve();},
      pause(){this.paused=true;},
      load(){},
      getAttribute(name){return name in attributes?attributes[name]:null;},
      removeAttribute(name){delete attributes[name];if(name==='src')this.src='';},
      requestVideoFrameCallback(){return ++state.watch;},
      cancelVideoFrameCallback(){},
      getVideoPlaybackQuality(){return {droppedVideoFrames:0,totalVideoFrames:0};},
      buffered:{length:0},
    };
    Object.defineProperty(element,'src',{
      get(){return attributes.src??'';},
      set(value){
        // 同じ値を入れ直したときは数えない（removeAttribute の '' も数えない）。
        if(attributes.src===String(value))return;
        attributes.src=String(value);
        state.srcs.push({element,at:state.now});
      },
    });
    Object.defineProperty(element,'preload',{get(){return attributes.preload??'';},set(value){attributes.preload=value;}});
    state.watch=state.watch??0;
    videos.push(element);
    return element;
  }};
  const sandbox=vm.createContext({document,URL,location:{href:manifestUrl},window:{},
    performance:{now:()=>state.now},
    Date:class extends Date{constructor(){super(1700000000000+state.now);}static now(){return 1700000000000+state.now;}},
    console:{warn(){}},
    fetch:async url=>({ok:true,json:async()=>structuredClone(String(url)===manifestUrl?manifest:graph)}),
    sessionStorage:{getItem:()=>null,setItem(){}},
    setTimeout:()=>0,
    Image:class{decode(){return Promise.resolve();}set src(url){this.url=url;queueMicrotask(()=>this.onload());}get src(){return this.url;}},
  });
  vm.runInContext(readFileSync(require.resolve('../web/avatar-core.js'),'utf8'),sandbox,{filename:'avatar-core.js'});
  vm.runInContext(readFileSync(require.resolve('../web/avatar-player.js'),'utf8'),sandbox,{filename:'avatar-player.js'});
  return {player:sandbox.window.AITuberAvatarPlayer,videos,
    get now(){return state.now;},set now(value){state.now=value;},
    srcs:state.srcs,
    opened:()=>videos.filter(element=>element.getAttribute('src')),
  };
}

// 発話を用意して、コマを描きながら予定を進める。stub の再生器は予定どおり進み、コマも届くことにする。
async function play(seconds,cues,{render=true}={}){
  const h=harness();
  const character=await h.player.load(manifestUrl);
  const loaded=h.opened().length;
  const speech=h.player.speech(character,cues,audio(seconds));
  h.player.warm(character,null,speech);
  const item={character,speech};
  const prepare=h.opened().length-loaded;
  if(!render)return {h,character,speech,prepare};
  const openAt=new Map();
  for(const entry of h.srcs)if(!openAt.has(entry.element))openAt.set(entry.element,entry.at);
  const missing=[];
  let elapsed=0;
  for(let position=-speech.lead;position<speech.end+.2;position+=1/60){
    h.now=(elapsed+=1/60)*1000;
    const state=h.player.frameState(item,position,h.now/1000);
    const clip=character.video.graph.clips[state.clip],element=clip.elements?.[state.slot??0];
    if(element&&!state.hold)element.currentTime=state.time;
    h.player.render(character,state);
    for(const entry of h.srcs)if(!openAt.has(entry.element))openAt.set(entry.element,state.at??0);
    if(element&&!state.hold&&!element.getAttribute('src'))missing.push({at:state.at,file:clip.file});
  }
  return {h,character,speech,prepare,openAt,missing};
}

test('発話の準備で読み始めるのは、予定の始めから VIDEO_LOAD_AHEAD 秒までに入る再生器だけ',async()=>{
  const {h,speech,prepare}=await play(40,CUES,{render:false});
  const players=new Set(speech.plan.filter(s=>!s.hold).map(s=>`${s.clip}/${s.slot??0}`));
  assert.ok(players.size>=15,`長い発話の再生器が少なすぎる: ${players.size}`);
  // 準備で増えるのは、4秒までに始まる区間のうち、まだ読み込んでいないものだけ（ページを開いたときに読む
  // 「待機から出る動画」は除く）。変更前は、予定の全部（19本）に src を入れて読み始めていた。
  const early=new Set(speech.plan.filter(s=>!s.hold&&s.start<=VIDEO_LOAD_AHEAD).map(s=>`${s.clip}/${s.slot??0}`));
  assert.ok(prepare<=early.size,`準備で読み始めた ${prepare} 本 > ${VIDEO_LOAD_AHEAD}秒までの再生器 ${early.size} 本`);
  assert.ok(prepare<=4,`準備で読み始めた本数が多い: ${prepare}`);
  assert.ok(h.videos.length>=players.size,'再生器が作られていない');
  assert.equal(h.player.VIDEO_LOAD_AHEAD,VIDEO_LOAD_AHEAD);
});

test('予定が進むと、次に使う動画をその少し前に読み始め、使うときには読み込み済みになっている',async()=>{
  const {character,speech,openAt,missing}=await play(40,CUES);
  assert.deepEqual(missing,[],'映す再生器に src が入っていないコマがある');
  const late=[];
  for(const segment of speech.plan){
    if(segment.hold)continue;
    const element=character.video.graph.clips[segment.clip].elements?.[segment.slot??0];
    const at=openAt.get(element);
    if(at==null)late.push({start:segment.start,file:character.video.graph.clips[segment.clip].file,why:'never'});
    else if(at>segment.start+1e-9)late.push({start:segment.start,file:character.video.graph.clips[segment.clip].file,openedAt:at});
    // 最初の窓（発話の準備で読む分）より後は、使い始める0.5秒以上前に読み始めている。
    else if(segment.start>VIDEO_LOAD_AHEAD&&segment.start-at<.5)
      late.push({start:segment.start,file:character.video.graph.clips[segment.clip].file,openedAt:at,lead:segment.start-at});
  }
  assert.deepEqual(late,[],'使う直前になって読み始めた再生器がある');
});

test('同じ再生器の読み込みは一度だけ始める（追い出されるまで src を入れ直さない）',async()=>{
  const {h,speech}=await play(40,CUES);
  const counts=new Map();
  for(const entry of h.srcs)counts.set(entry.element,(counts.get(entry.element)??0)+1);
  const reopened=[...counts].filter(([,count])=>count>1).map(([element])=>element.id);
  assert.deepEqual(reopened,[],'同じ再生器の src を入れ直している');
  // 読み込みを始めた本数は、使う再生器と、ページを開いたときに読む「待機から出る動画」の数に収まる。
  const players=new Set(speech.plan.filter(s=>!s.hold).map(s=>`${s.clip}/${s.slot??0}`)).size;
  assert.ok(h.srcs.length<=players+names.length,`読み込みを始めた本数 ${h.srcs.length} > ${players+names.length}`);
});

// Chrome は使っていない動画を休ませ、デコーダーを手放す。休んだまま切り替えると、その瞬間に作り直しが入り、描画が止まることがある。
// 同じ位置への seek でも起きるので、もう使う位置にある動画にも、しばらく触っていなければ seek を出す。
test('しばらく使っていない動画は、使う位置にあっても切り替えの前に seek で起こす',async()=>{
  const h=harness(),character=await h.player.load(manifestUrl);
  const prepare=()=>{const speech=h.player.speech(character,CUES,audio(40));h.player.warm(character,null,speech);return speech;};
  const {plan}=prepare();
  const first=plan.find(s=>!s.hold&&s.clip!==character.video.rest),element=character.video.graph.clips[first.clip].elements[first.slot??0];
  assert.ok(first.start<=VIDEO_LOAD_AHEAD,'準備で頭出しする区間ではない');
  let seeks=0,time=element.currentTime;
  Object.defineProperty(element,'currentTime',{get:()=>time,set(value){time=value;seeks++;}});
  h.now=1000;prepare();
  assert.equal(seeks,0,'起きたばかりの動画に seek を出し直している');
  h.now=60000;prepare();
  assert.equal(seeks,1,'休んでいる動画を起こしていない（または何度も起こしている）');
  assert.equal(time,first.offset??time);
});

// 起こしただけ・読み込んだだけの動画は、待機中の動画が多いと切り替えの前にまた休まされる。速度 0 の再生状態なら休まされない。
test('近く使う動画は、切り替えまで速度 0 の再生状態で起こしておき、使わなくなったら止める',async()=>{
  const h=harness(),character=await h.player.load(manifestUrl),{video}=character;
  const speech=h.player.speech(character,CUES,audio(40));h.player.warm(character,null,speech);
  const item={character,speech},elementOf=s=>video.graph.clips[s.clip].elements[s.slot??0];
  const held=()=>h.videos.filter(e=>!e.paused&&e!==video.active);
  const first=speech.plan.find(s=>!s.hold),element=elementOf(first);
  const early=new Set(speech.plan.filter(s=>!s.hold&&s.start<=VIDEO_LOAD_AHEAD).map(elementOf));
  assert.ok(held().length>0,'起こしたまま待っている動画がない');
  assert.ok(held().every(e=>early.has(e)&&e.playbackRate===0),'近く使わない動画か、進んでいる動画がある');
  // 切り替えたら、そのまま予定の速さで流れる。
  h.now=1000;h.player.render(character,h.player.frameState(item,-speech.lead,1));
  assert.equal(video.active,element);
  assert.equal(element.paused,false);
  assert.ok(element.playbackRate>0,'切り替えても速度 0 のまま');
  // 発話が終わって（または中止で）待機の絵に戻ったら、待たせていた動画は止める。
  h.player.render(character,h.player.frameState({character,speech:null},-Infinity,2));
  assert.deepEqual(held().map(e=>e.id),[],'使わなくなった動画を起こしたままにしている');
});

test('videoPreseeks は until より後に始まる区間を含めない（指定しなければ従来どおり全部）',()=>{
  const plan=[
    {clip:0,slot:0,start:0,end:1,offset:0},
    {clip:1,slot:0,start:1,end:2,offset:.2},
    {clip:1,slot:1,start:2,end:3,offset:.4},
    {clip:2,slot:0,start:3,end:4,offset:.6,hold:true},
    {clip:1,slot:0,start:5,end:6,offset:.8},
  ];
  assert.deepEqual(videoPreseeks(plan),[{clip:0,slot:0,offset:0},{clip:1,slot:0,offset:.2},{clip:1,slot:1,offset:.4}]);
  assert.deepEqual(videoPreseeks(plan,0,2),[{clip:1,slot:0,offset:.2},{clip:1,slot:1,offset:.4}]);
  assert.deepEqual(videoPreseeks(plan,0,1),[{clip:1,slot:0,offset:.2}]);
  assert.deepEqual(videoPreseeks(plan,2.5,4),[]);
  // 5秒以降にまた使う再生器も、until を外せば含める。
  assert.deepEqual(videoPreseeks(plan,2.5),[{clip:1,slot:0,offset:.8}]);
});
