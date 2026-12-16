const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const core=require('../web/avatar-core.js');
const {MOUTH_RATE,videoPlan,videoSpeech,videoNodTiming,videoAt,videoPreseeks,VIDEO_FIT_RATE}=core;

const clip=(from,to,duration)=>({from,to,duration});
const graph={home:'待機',keyframes:{待機:[],お礼:['thanks']},clips:[
 clip('待機','待機',2.4),clip('待機','お礼',1.2),clip('お礼','お礼',2.5),clip('お礼','待機',.9),
]};
const cues=[{gesture:'thanks',anchor:3.6}],duration=6;
const levels=(first,last=first+3)=>Array.from({length:duration*MOUTH_RATE},(_,i)=>i>=first&&i<last?'closed':'open');
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} != ${b}`);

test('発話中に始まる頷きは直後の一息へ移し、前後のしゃべり待ちで吸収する',()=>{
 const original=videoSpeech(graph,cues,duration),adjusted=videoSpeech(graph,cues,duration,levels(36));
 const [before,nod,after,back]=adjusted.plan;
 assert.ok(original.plan[1].start<3);
 assert.equal(nod.start,3);
 assert.equal(before.end,nod.start);
 assert.equal(nod.end,after.start);
 assert.equal(after.end,back.start);
 near(nod.end-nod.start,original.plan[1].end-original.plan[1].start);
 assert.deepEqual(nod.ease,original.plan[1].ease);
 assert.equal(nod.rate,original.plan[1].rate);
 assert.deepEqual(back,original.plan[3]);
 assert.equal(adjusted.lead,original.lead);
 assert.deepEqual(adjusted.plan.map(s=>[s.clip,s.slot,s.hold]),original.plan.map(s=>[s.clip,s.slot,s.hold]));
 assert.deepEqual(videoPreseeks(adjusted.plan),videoPreseeks(original.plan));
 for(const s of adjusted.plan){
   const previous=videoAt(adjusted.plan,s.end-1e-9),next=videoAt(adjusted.plan,s.end);
   near(previous.rate,next.rate);
   near(previous.time,graph.clips[s.clip].duration);
   assert.ok([s.rate,s.ease.from,s.ease.to].every(r=>r>=VIDEO_FIT_RATE[0]&&r<=VIDEO_FIT_RATE[1]));
 }
 assert.ok(after.rate<=1.2);
});

test('音声の無音位置に lead を加え、0.5秒ちょうどは許すが上限を超えたら動かさない',()=>{
 const plan=videoPlan(graph,duration,cues);
 const start=plan[1].start,lead=start+.5-25/MOUTH_RATE;
 const adjusted=videoNodTiming(graph,plan,levels(25),lead);
 near(adjusted[1].start,start+.5);
 near(adjusted[1].start-lead,25/MOUTH_RATE);
 assert.strictEqual(videoNodTiming(graph,plan,levels(26),lead),plan);
});

test('短い無音、発話末尾、すでに無音中の入り、無音なしでは予定を変えない',()=>{
 const plan=videoPlan(graph,duration,cues);
 for(const input of [levels(36,38),levels(36,72),levels(30),levels(0,36),levels(0,0),[]]){
   assert.strictEqual(videoNodTiming(graph,plan,input),plan);
 }
});

test('待ちループの速度が足りない、または止まらずつなげない場合は従来どおり',()=>{
 const original=videoPlan(graph,5.2,[{gesture:'thanks',anchor:3.2}]);
 // 開始は約2.24秒なので2.5秒までの待ちは上限内だが、後ろのループが1.2倍に収まらない。
 assert.strictEqual(videoNodTiming(graph,original,levels(30)),original);
 const plan=videoPlan(graph,duration,cues);
 const noLoop=plan.map((s,i)=>i===0?{...s,ease:undefined,hold:true}:s);
 assert.strictEqual(videoNodTiming(graph,noLoop,levels(36)),noLoop);
});

test('明示的な「頷き」キーフレームも対象にし、無関係な身ぶりには適用しない',()=>{
 const plan=videoPlan(graph,duration,cues);
 const renamed=to=>({...graph,keyframes:{待機:[],[to]:['other']},clips:graph.clips.map(c=>({...c,
   from:c.from==='お礼'?to:c.from,to:c.to==='お礼'?to:c.to,
 }))});
 assert.equal(videoNodTiming(renamed('頷き'),plan,levels(36))[1].start,3);
 assert.strictEqual(videoNodTiming(renamed('強調'),plan,levels(36)),plan);
});

test('プレイヤーはデコード済み音声から一息を取り、再生時間や口の先行は変えない',()=>{
 const scope={window:{},AITuberAvatarCore:core,performance:{now:()=>0},document:{createElement:()=>({currentTime:0,addEventListener(){}})}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../web/avatar-player.js'),'utf8'),scope);
 const player=scope.window.AITuberAvatarPlayer;
 const sampleRate=12000,pcm=new Float32Array(duration*sampleRate).fill(.2);
 pcm.fill(0,3*sampleRate,3.25*sampleRate);
 const buffer={sampleRate,duration,numberOfChannels:1,getChannelData:()=>pcm};
 const character={video:{graph:{...graph,clips:graph.clips.map(c=>({...c}))},tags:{thanks:['thanks']},loaded:[]}};
 const original=videoSpeech(graph,cues,duration),speech=player.speech(character,cues,buffer,.05);
 assert.equal(player.frameState({character,speech},2.99,0).clip,0);
 assert.equal(player.frameState({character,speech},3,0).clip,1);
 assert.equal(speech.duration,duration);
 assert.equal(speech.end,original.plan.at(-1).end);
 assert.equal(core.audioDelay(speech),original.lead);
 assert.equal(speech.mouthLead,0);
});
