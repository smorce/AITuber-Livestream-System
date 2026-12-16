// 体の動画の再生速度：plan の rate 計算、playbackRate 設定、速度補正（catch-up）、seek、hold、表示コマの時刻の扱い。
// 停止対策や口パク同期（planTimeAt・mouthLead:0・rVFC の1予約化）によって体の動画の再生速度が下がらないことを固定する。
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const core=require('../web/avatar-core.js');
const {videoSpeech,videoAt,VIDEO_LOOP_RATE,VIDEO_FIT_LOOP,VIDEO_FIT_RETURN,VIDEO_FIT_TAIL,VIDEO_FIT_TAILS,VIDEO_FIT_EASE,VIDEO_FIT_RATE,VIDEO_FIT_LAST,VIDEO_RATE_MAX}=core;

const CHAIN_CLIPS=[
 {file:'home.mp4',src:'home.mp4',from:'正面',to:'正面',duration:5,fps:24,in:.8,out:4,frames:[[240,240,0,1]]},
 {file:'go_a.mp4',src:'go_a.mp4',from:'正面',to:'A',duration:2.5,fps:24,out:2.3,frames:[[240,240,0,1]]},
 {file:'ret_a.mp4',src:'ret_a.mp4',from:'A',to:'正面',duration:2.5,fps:24,frames:[[240,240,0,1]]},
 {file:'loop_a1.mp4',src:'loop_a1.mp4',from:'A',to:'A',duration:2.3,fps:24,in:.4,out:2,frames:[[240,240,0,1]]},
 {file:'loop_a2.mp4',src:'loop_a2.mp4',from:'A',to:'A',duration:4.4,fps:24,in:.45,out:3.2,frames:[[240,240,0,1]]},
 {file:'go_b.mp4',src:'go_b.mp4',from:'正面',to:'B',duration:2,fps:24,frames:[[240,240,0,1]]},
 {file:'ret_b.mp4',src:'ret_b.mp4',from:'B',to:'正面',duration:2.2,fps:24,frames:[[240,240,0,1]]},
 {file:'a_to_b.mp4',src:'a_to_b.mp4',from:'A',to:'B',duration:2.4,fps:24,frames:[[240,240,0,1]]},
 {file:'b_to_a.mp4',src:'b_to_a.mp4',from:'B',to:'A',duration:2.1,fps:24,frames:[[240,240,0,1]]},
 {file:'loop_b.mp4',src:'loop_b.mp4',from:'B',to:'B',duration:3,fps:24,in:.3,out:2.6,frames:[[240,240,0,1]]},
 // 予備の身ぶり（長い待ちで行って戻る道に使う）。実素材の VIDEO_LOOP_NEUTRAL と同じ位置づけ。
 {file:'go_n.mp4',src:'go_n.mp4',from:'正面',to:'palm_up',duration:2.1,fps:24,out:1.5,frames:[[240,240,0,1]]},
 {file:'ret_n.mp4',src:'ret_n.mp4',from:'palm_up',to:'正面',duration:2,fps:24,out:1.5,frames:[[240,240,0,1]]},
 {file:'a_to_n.mp4',src:'a_to_n.mp4',from:'A',to:'palm_up',duration:1.9,fps:24,out:1.5,frames:[[240,240,0,1]]},
 {file:'n_to_a.mp4',src:'n_to_a.mp4',from:'palm_up',to:'A',duration:2,fps:24,out:1.5,frames:[[240,240,0,1]]},
 {file:'b_to_n.mp4',src:'b_to_n.mp4',from:'B',to:'palm_up',duration:1.7,fps:24,out:1.5,frames:[[240,240,0,1]]},
 {file:'n_to_b.mp4',src:'n_to_b.mp4',from:'palm_up',to:'B',duration:1.6,fps:24,out:1.5,frames:[[240,240,0,1]]},
 {file:'loop_n1.mp4',src:'loop_n1.mp4',from:'palm_up',to:'palm_up',duration:3.3,fps:24,in:.5,out:2.7,frames:[[240,240,0,1]]},
 {file:'loop_n2.mp4',src:'loop_n2.mp4',from:'palm_up',to:'palm_up',duration:4.4,fps:24,in:.8,out:4,frames:[[240,240,0,1]]},
];
const CHAIN_GRAPH={home:'正面',keyframes:{'正面':[],'A':['a'],'B':['b'],'palm_up':['palm_up']},clips:CHAIN_CLIPS,mouths:{closed:'m.png'}};

function createHarness(clock,{probe=null}={}){
 const createCanvas=()=>({
  width:480,height:480,frameVersion:0,draws:0,
  getContext(){
   const self=this;
   return {
    setTransform(){},drawImage(){self.draws++;},clearRect(){},
    createRadialGradient:()=>({addColorStop(){}}),
    fillRect(){},translate(){},rotate(){},scale(){},
    globalAlpha:1,globalCompositeOperation:'source-over',
   };
  },
 });
 const createVideo=()=>({
  currentTime:0,playbackRate:1,paused:true,seeking:false,readyState:4,networkState:1,
  buffered:{length:1,start:()=>0,end:()=>10},
  muted:true,playsInline:true,preload:'auto',src:'',
  _rvfc:new Map(),_nextId:1,
  addEventListener(){},removeAttribute(){},load(){},
  play(){this.paused=false;return Promise.resolve();},
  pause(){this.paused=true;},
  requestVideoFrameCallback(cb){const id=this._nextId++;this._rvfc.set(id,cb);return id;},
  cancelVideoFrameCallback(id){this._rvfc.delete(id);},
  fireRvfc(nowMs,mediaTime=this.currentTime){
   const cbs=[...this._rvfc.entries()];
   this._rvfc.clear();
   for(const [,cb] of cbs)cb(nowMs,{mediaTime});
  },
 });
 const scope={
  window:{},
  AITuberAvatarCore:core,
  AITuberProbe:probe?new Set(probe):undefined,
  performance:{now:()=>clock.now*1000},
  document:{createElement:tag=>tag==='video'?createVideo():createCanvas()},
  sessionStorage:{getItem:()=>null,setItem(){}},
  setTimeout:()=>0,clearTimeout(){},
  console:{warn(){},error(){}},
 };
 scope.globalThis=scope;
 vm.runInNewContext(fs.readFileSync(require.resolve('../web/avatar-player.js'),'utf8'),scope);
 return {player:scope.window.AITuberAvatarPlayer,createCanvas};
}

function makeCharacter(createCanvas){
 const graph={...CHAIN_GRAPH,clips:CHAIN_CLIPS.map(c=>({...c}))};
 const img={width:40,height:30};
 const video={graph,mouths:{closed:img,a:img,i:img,u:img,e:img,o:img,half:img},tags:{a:['a'],b:['b']},rest:0,active:null,loaded:[]};
 return {manifest:{size:{width:480,height:480}},canvas:createCanvas(),video};
}

const close=(a,b,eps=1e-6)=>assert.ok(Math.abs(a-b)<eps,`${a} != ${b}`);

test('体の動画の速さ定数と、代表的な予定（videoSpeech）の rate 分布は規定どおり',()=>{
 // しゃべり待ちは 1.0 倍。±5% は、整数回の尺が合わないときに移る動画で吸収しきれない端数のため。
 assert.deepEqual(VIDEO_LOOP_RATE,[.95,1.05]);
 assert.deepEqual(VIDEO_FIT_LOOP,VIDEO_LOOP_RATE);
 assert.equal(VIDEO_FIT_RETURN,1.15);
 assert.equal(VIDEO_FIT_TAIL,.55);
 assert.deepEqual(VIDEO_FIT_TAILS,[.5,1]);
 assert.equal(VIDEO_FIT_EASE,.4);
 assert.deepEqual(VIDEO_FIT_RATE,[.7,1.5]);
 // 最後の手段（1.0 で余韻の時間に収まる並びが無い短い発話）だけ、旧来の範囲まで許す。
 assert.deepEqual(VIDEO_FIT_LAST,[.7,1.2]);
 assert.equal(VIDEO_RATE_MAX,1.4);

 // 標準的な1身ぶり発話（6.5秒）: 入り→予備の身ぶりへ行って戻る→戻り。
 // しゃべり待ちは 1.0 倍。同じしゃべり待ちが3回続くより、予備の身ぶり（palm_up）へ行って戻る道で端数を吸収する。
 const {lead,plan}=videoSpeech(CHAIN_GRAPH,[{gesture:'a',anchor:.26}],6.5);
 close(lead,1);
 assert.equal(plan.length,5);
 const loops=plan.filter(s=>CHAIN_CLIPS[s.clip].from===CHAIN_CLIPS[s.clip].to);
 assert.equal(loops.length,1);
 for(const s of loops)close(s.rate,1);
 // 予定の速さは VIDEO_FIT_RATE の範囲内で、戻り区間は VIDEO_FIT_RETURN（1.15）前後。
 const rates=[];
 for(let t=0;t<plan.at(-1).end;t+=1/60)rates.push(videoAt(plan,t).rate);
 const mean=rates.reduce((a,x)=>a+x,0)/rates.length;
 close(mean,1.08,.01);
 assert.ok(Math.min(...rates)>=VIDEO_FIT_RATE[0]&&Math.max(...rates)<=VIDEO_FIT_RATE[1]);
 // この発話には 1.0 倍未満の瞬間が無い（入り・行って戻る道は 1.09〜1.12、しゃべり待ちは 1.00、戻りは 1.17）。
 assert.equal(rates.filter(r=>r<1-1e-9).length,0);
 const ret=plan.at(-1);
 close(videoAt(plan,(ret.start+ret.end)/2).rate,VIDEO_FIT_RETURN,.05);
 // 身ぶりなし（3.4秒）は等速（1.0倍）のまま。
 const plain=videoSpeech(CHAIN_GRAPH,[],3.4);
 assert.equal(plain.lead,0);
 for(let t=0;t<plain.plan.at(-1).end;t+=1/60)close(videoAt(plain.plan,t).rate,1,1e-6);
});

test('renderVideo の playbackRate・速度補正（catch-up）・seek・hold は予定どおりで、表示コマの時刻（mediaTime）に引きずられない',()=>{
 const clock={now:10};
 const {player,createCanvas}=createHarness(clock);
 const character=makeCharacter(createCanvas);
 const audio={duration:6.5,sampleRate:8000,numberOfChannels:1,getChannelData:()=>new Float32Array(8000*6.5).fill(.2)};
 const sp=player.speech(character,[{gesture:'a',anchor:.26}],audio,.05);
 const pos=2; // しゃべり待ち区間の中
 const state=player.frameState({character,speech:sp},pos,clock.now);
 player.render(character,state);
 const el=character.video.active;
 assert.equal(el.paused,false);

 // 1) drift = 0 → playbackRate は state.rate そのもの（mediaTime が遅れていても体の速さは落ちない）。
 el.currentTime=state.time;
 el.fireRvfc(clock.now*1000,state.time-.15);
 clock.now+=1/60;
 player.render(character,player.frameState({character,speech:sp},pos,clock.now));
 close(el.playbackRate,state.rate,.011);

 // 2) drift = +0.3（遅れ）→ 最大 VIDEO_CATCH (+25%) まで加速して追いつく。
 el.currentTime=state.time-.3;
 clock.now+=1/60;
 player.render(character,state);
 close(el.playbackRate,state.rate*1.25,.011);

 // 3) drift = -0.3（進みすぎ）→ 最大 VIDEO_CATCH (-25%) まで減速する。
 el.currentTime=state.time+.3;
 clock.now+=1/60;
 player.render(character,state);
 close(el.playbackRate,state.rate*.75,.011);

 // 4) drift = +0.6（VIDEO_SEEK 0.5秒超）→ 予定位置へ seek する。
 el.currentTime=state.time-.6;
 clock.now+=1/60;
 player.render(character,state);
 close(el.currentTime,state.time,.01);

 // 5) hold:true では pause される。
 clock.now+=1/60;
 player.render(character,{...state,hold:true});
 assert.equal(el.paused,true);
});

test('連続60fps再生では rVFC あり/なしで体の playbackRate・進行時刻が一致し、毎コマ bodyFrame が更新される',()=>{
 function simulate(probe){
  const clock={now:10};
  const {player,createCanvas}=createHarness(clock,{probe});
  const character=makeCharacter(createCanvas);
  const audio={duration:6.5,sampleRate:8000,numberOfChannels:1,getChannelData:()=>new Float32Array(8000*6.5).fill(.2)};
  const sp=player.speech(character,[{gesture:'a',anchor:.26}],audio,.05);
  const dt=1/60,rates=[],times=[],bodyUpdates=[];
  let prevPose=null;
  for(let pos=-sp.lead;pos<=sp.end;pos+=dt){
   clock.now+=dt;
   const act=character.video.active;
   if(act&&!act.paused){
    act.currentTime+=dt*act.playbackRate;
    act.fireRvfc(clock.now*1000,act.currentTime);
   }
   const st=player.frameState({character,speech:sp},pos,clock.now);
   player.render(character,st);
   rates.push(character.video.active.playbackRate);
   times.push(character.video.active.currentTime);
   if(character.video.poseTime!==prevPose){bodyUpdates.push(character.video.poseTime);prevPose=character.video.poseTime;}
  }
  return {rates,times,bodyUpdates,frameVersion:character.canvas.frameVersion};
 }
 const withRvfc=simulate(null);
 const withoutRvfc=simulate(['rvfc']);
 assert.equal(withRvfc.rates.length,withoutRvfc.rates.length);
 for(let i=0;i<withRvfc.rates.length;i++){
  close(withRvfc.rates[i],withoutRvfc.rates[i],1e-9);
  close(withRvfc.times[i],withoutRvfc.times[i],1e-9);
 }
 // rVFC の1予約化でコマが間引かれず、全 rAF で bodyFrame と canvas.frameVersion が進んでいる。
 assert.equal(withRvfc.bodyUpdates.length,withRvfc.rates.length);
 assert.equal(withRvfc.frameVersion,withRvfc.rates.length);
});
