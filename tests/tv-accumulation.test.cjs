'use strict';
// tv-controller.js を長時間動かしたとき（リロードせずに発話を何百回も繰り返したとき）に
// 増え続けるものがないことを確かめる。bench/tv.bench.cjs と同じく vm・偽DOM・偽時計で動かすが、
// リスナ数・未解除タイマー数・生成した video 要素・Blob URL・音声ソースを数えるため、偽DOM はここに書く。
// 発話は 200 回（固定D・lipsync・取り消し・失敗・clear・フォールバック・接続断を混ぜる）。

const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {read,extractFunction,TV_HTML}=require('../bench/tv.bench.cjs');

// ---- 偽の時計：未解除のタイマーを数えられるようにする ----
function fakeClock(){
 let now=0,seq=0;const timers=new Map();
 return {
   timers,
   get now(){return now;},
   setTimeout(fn,ms=0,...args){const id=++seq;timers.set(id,{fn,at:now+Math.max(0,+ms||0),args});return id;},
   setInterval(fn,ms=0,...args){const id=++seq;timers.set(id,{fn,at:now+ms,every:ms,args});return id;},
   clearTimeout(id){timers.delete(id);},
   clearInterval(id){timers.delete(id);},
   advance(target){
     for(;;){
       let next=null;
       for(const [id,t] of timers)if(t.at<=target&&(!next||t.at<next[1].at||(t.at===next[1].at&&id<next[0])))next=[id,t];
       if(!next)break;
       const [id,t]=next;now=t.at;
       if(t.every)t.at+=t.every;else timers.delete(id);
       t.fn(...t.args);
     }
     now=target;
   },
   pendingTimeouts(){let n=0;for(const t of timers.values())if(!t.every)n++;return n;},
   intervals(){let n=0;for(const t of timers.values())if(t.every)n++;return n;},
 };
}
// 固定seedの乱数（mulberry32）。待機動画の選択（chooseIdle）を毎回同じにする。
function rng(seed=1){return ()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};}
const drain=()=>new Promise(resolve=>setImmediate(resolve));

// ---- 偽の要素：種類ごとのリスナを数える ----
function listenerTarget(obj={}){
 const handlers=new Map();
 obj.addEventListener=(type,fn)=>{(handlers.get(type)??handlers.set(type,[]).get(type)).push(fn);};
 obj.removeEventListener=(type,fn)=>{const list=handlers.get(type);if(list){const i=list.indexOf(fn);if(i>=0)list.splice(i,1);}};
 obj.dispatch=(type,event={})=>{for(const fn of [...(handlers.get(type)??[])])fn({target:obj,...event});};
 obj.listenerCount=()=>{let n=0;for(const list of handlers.values())n+=list.length;return n;};
 obj.listenerCounts=()=>Object.fromEntries([...handlers].map(([k,v])=>[k,v.length]));
 return obj;
}

function harness(){
 const clock=fakeClock(),sends=[],sources=[],sockets=[];
 const ids=new Map();
 const el=id=>listenerTarget({id,textContent:'',checked:id==='loop',value:'',style:{},closest(){return null;}});
 const $=id=>{if(!ids.has(id))ids.set(id,el(id));return ids.get(id);};
 let created=0,blobURLs=0,revoked=0;
 function makeVideo(id,duration){
   const v=listenerTarget({id,duration,currentTime:0,playbackRate:1,readyState:4,videoWidth:1280,videoHeight:720,paused:true,ended:false,muted:false,seeking:false,src:id,style:{},
     parentElement:{appendChild(){}},
     play(){v.paused=false;v.ended=false;return Promise.resolve();},pause(){v.paused=true;},
     // 読み込み：src に bad を含めば error、そうでなければ loadeddata（少し後に通知）。
     load(){
       const src=v.src;v.readyState=0;
       clock.setTimeout(()=>{
         if(v.src!==src)return;
         if(/bad/.test(src)){v.dispatch('error');return;}
         v.readyState=4;v.duration=duration;v.currentTime=0;v.ended=false;v.dispatch('loadeddata');
       },10);
     },
   });
   return v;
 }
 const idleVideo=makeVideo('待機A',1),speechVideo=makeVideo('待機D',1);
 let ctxTime=0;
 class AudioContext{
   get state(){return 'running';}
   get currentTime(){return ctxTime;}
   resume(){return Promise.resolve();}
   get destination(){return {};}
   decodeAudioData(){return Promise.resolve({duration:.5});}
   createBufferSource(){const s={buffer:null,onended:null,connected:false,connect(){s.connected=true;},disconnect(){s.connected=false;},start(at=ctxTime){s.at=at;},stop(){s.stopped=true;}};sources.push(s);return s;}
 }
 class WebSocket{
   static OPEN=1;
   constructor(url){this.url=url;this.readyState=1;sockets.push(this);}
   send(data){
     const event=JSON.parse(data);sends.push(event);
     if(event.type==='ping')clock.setTimeout(()=>{if(this.readyState===1)this.onmessage?.({data:JSON.stringify({type:'pong'})});},5);
   }
   close(){if(this.readyState!==1)return;this.readyState=3;this.onclose?.();}
 }
 const document=listenerTarget({hidden:false,createElement(){created++;return makeVideo('clip'+created,1);}});
 const windowTarget=listenerTarget({});
 let listeners=0;
 const avatarPlayer={listen(){listeners++;},noteGap(){},frameState(){return {};},render(){return {width:1,height:1,frameVersion:0};},blend(){},warm(){},catchingUp(){return false;},videoEvents(){return [];},load:async()=>({}),speech(){return {};}};
 const sandbox=vm.createContext({
   console,JSON,Math:Object.assign(Object.create(Math),{random:rng(7)}),Promise,Error,Set,Map,Number,String,Object,Array,URLSearchParams,queueMicrotask,
   location:{protocol:'http:',host:'tv.test',search:''},
   performance:{now:()=>clock.now},
   Date:class extends Date{constructor(...a){super(...(a.length?a:[1700000000000+clock.now]));}static now(){return 1700000000000+clock.now;}},
   setTimeout:clock.setTimeout,clearTimeout:clock.clearTimeout,setInterval:clock.setInterval,clearInterval:clock.clearInterval,
   URL:{createObjectURL(){blobURLs++;return 'blob:'+blobURLs;},revokeObjectURL(){revoked++;}},
   fetch:async url=>/bad/.test(url)?{ok:false}:{ok:true,arrayBuffer:async()=>new ArrayBuffer(8)},
   AudioContext,WebSocket,document,$,
   idleVideo,speechVideo,video:idleVideo,videos:[idleVideo,speechVideo],
   speechFlag:false,speechReady:false,debugOn:false,debugClip:idleVideo,isVideo:true,pendingTransition:null,
   syncVideoSettings(){},
 });
 sandbox.window=sandbox;
 sandbox.addEventListener=windowTarget.addEventListener;
 sandbox.globalThis=sandbox;
 sandbox.switchVideo=next=>{
   sandbox.window.AITuberTV?.beforeSwitch();
   if(sandbox.video!==next)sandbox.video.pause();
   next.currentTime=0;next.ended=false;next.paused=false;sandbox.video=next;sandbox.updateSpeechUI();
 };
 vm.runInContext(read('web/playback-core.js'),sandbox,{filename:'playback-core.js'});
 vm.runInContext(read('web/avatar-core.js'),sandbox,{filename:'avatar-core.js'});
 sandbox.AITuberAvatarPlayer=avatarPlayer;
 const html=read(TV_HTML);
 vm.runInContext([extractFunction(html,'setText',true),...['activeEditorClip','updateSpeechUI','onClipEnded'].map(n=>extractFunction(html,n))].join('\n')+'\nthis.activeEditorClip=activeEditorClip;this.updateSpeechUI=updateSpeechUI;this.onClipEnded=onClipEnded;',sandbox);
 vm.runInContext(read('web/tv-controller.js'),sandbox,{filename:'tv-controller.js'});
 const tv=sandbox.AITuberTV;
 for(const v of [idleVideo,speechVideo])v.addEventListener('ended',()=>sandbox.onClipEnded(v));
 async function step(n=1){
   for(let i=0;i<n;i++){
     const target=clock.now+25;
     ctxTime+=.025;
     for(const v of sandbox.videos)if(!v.paused&&!v.ended&&v.readyState>=2){
       v.currentTime=Math.min(v.duration,v.currentTime+.025*v.playbackRate);
       if(v.currentTime>=v.duration){v.ended=true;v.paused=true;v.dispatch('ended');}
     }
     for(const s of sources)if(s.at!=null&&!s.stopped&&!s.done&&ctxTime>=s.at+s.buffer.duration){s.done=true;s.onended?.();}
     clock.advance(target);
     await drain();
     peakNow();
   }
 }
 // 発話の途中（読み込み中・再生中）の最大値。待機に戻ったときの値とは別に見る。
 let peak={};
 function peakNow(){peak.speechListeners=Math.max(peak.speechListeners??0,speechVideo.listenerCount());peak.pendingTimeouts=Math.max(peak.pendingTimeouts??0,clock.pendingTimeouts());}
 function takePeak(){const p=peak;peak={};return p;}
 const socket=()=>sockets[sockets.length-1];
 async function message(event){socket().onmessage({data:JSON.stringify(event)});await drain();peakNow();await drain();peakNow();}
 // 蓄積しうるものの現在値。
 function measure(){
   const elements=[...ids.values()];
   return {
     videoListeners:sandbox.videos.reduce((n,v)=>n+v.listenerCount(),0),
     speechListeners:speechVideo.listenerCount(),
     docListeners:document.listenerCount(),
     windowListeners:windowTarget.listenerCount(),
     elementListeners:elements.reduce((n,e)=>n+e.listenerCount(),0),
     pendingTimeouts:clock.pendingTimeouts(),
     intervals:clock.intervals(),
     videos:sandbox.videos.length,
     createdVideos:created,
     liveBlobURLs:blobURLs-revoked,
     connectedSources:sources.filter(s=>s.connected).length,
     openSockets:sockets.filter(s=>s.readyState===1).length,
     diagListeners:listeners,
     snapshotArrays:(()=>{const s=tv.snapshot();return s.stalls.length+s.events.length;})(),
   };
 }
 return {sandbox,tv,clock,sends,sockets,step,message,measure,takePeak,idleVideo,speechVideo,$};
}

// 発話が終わって待機に戻るまで（上限つきで）進める。
async function settle(h,maxSteps=400){
 for(let i=0;i<maxSteps;i++){
   const s=h.tv.snapshot();
   if(s.phase==='idle'&&h.sandbox.video!==h.speechVideo&&!h.sandbox.pendingTransition&&h.clock.pendingTimeouts()<=1)break;
   await h.step();
 }
 await h.step(4);
}

async function longRun(count=200){
 const h=harness();
 h.idleVideo.play();
 let generation=1;
 const hello=()=>h.message({type:'hello',owner:true,generation,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3});
 await hello();
 await h.step(4);
 const samples=[];
 const outcomes={};
 for(let i=0;i<count;i++){
   const kind=['fixed','lipsync','clear','failedAudio','badVideo','cancel','fixed','lipsyncCancel','reconnect','failedAudio'][i%10];
   const id='u'+i;
   const base={type:'utterance',id,generation,url:'/a.wav'};
   h.takePeak();
   if(kind==='fixed')await h.message({...base,mode:'fixed'});
   else if(kind==='lipsync')await h.message({...base,mode:'lipsync',video_url:'/v'+i+'.mp4'});
   else if(kind==='badVideo')await h.message({...base,mode:'lipsync',video_url:'/bad'+i+'.mp4'});
   else if(kind==='failedAudio')await h.message({...base,mode:i%20<10?'fixed':'lipsync',url:'/bad.wav',video_url:'/v'+i+'.mp4'});
   else if(kind==='clear'){
     await h.message({...base,mode:'fixed'});
     await h.step(10+i%40);
     generation++;await h.message({type:'clear',generation});
   }else if(kind==='cancel'){
     await h.message({...base,mode:'fixed'});
     await h.step(5+i%60);
     h.tv.cancel();
   }else if(kind==='lipsyncCancel'){
     // 動画の読み込み中に取り消す（loadSpeech の loadeddata/error が残らないか）。
     await h.message({...base,mode:'lipsync',video_url:'/v'+i+'.mp4'});
     h.tv.cancel();
   }else if(kind==='reconnect'){
     await h.message({...base,mode:'fixed'});
     await h.step(8);
     h.sockets[h.sockets.length-1].close();
     await h.step(70);// 1500ms 後に再接続
     await hello();
   }
   await settle(h);
   const last=h.sends.filter(e=>e.id===id).map(e=>e.type);
   const result=last.includes('ended')?'ended':last.includes('failed')?'failed':last.includes('cancelled')?'cancelled':'other';
   outcomes[result]=(outcomes[result]||0)+1;
   const p=h.takePeak();
   samples.push({...h.measure(),peakSpeechListeners:p.speechListeners??0,peakPendingTimeouts:p.pendingTimeouts??0});
 }
 return {h,samples,outcomes};
}

const max=(samples,key)=>Math.max(...samples.map(s=>s[key]));

test('tv-controller：200 回の発話（取り消し・失敗・clear・再接続を含む）で増え続けるものがない',async()=>{
 const {h,samples,outcomes}=await longRun(200);
 // 台本が実際に各経路を通ったこと。
 assert.ok(outcomes.ended>=80,`正常終了 ${outcomes.ended}`);
 assert.ok(outcomes.failed>=20,`失敗 ${outcomes.failed}`);
 assert.ok(outcomes.cancelled>=30,`取り消し ${outcomes.cancelled}`);
 assert.ok(h.sends.filter(e=>e.type==='fallback').length>=20,'フォールバックを通っていない');
 assert.ok(h.sends.some(e=>e.type==='cancelled'),'取り消しを通っていない');
 assert.equal(h.sockets.length,1+20,'再接続の回数');
 const first=samples.slice(0,20),last=samples.slice(-20);
 const report={};
 for(const key of Object.keys(samples[0]))report[key]={first:max(first,key),last:max(last,key),max:max(samples,key)};
 console.log('tv-accumulation',JSON.stringify(report));
 // 前半と後半で同じ上限にとどまる（増え続けない）。
 // 発話途中の最大値（peak*）は ping/pong の時刻との重なりで ±1 するため、下の絶対値の上限で見る。
 for(const key of Object.keys(report))if(!key.startsWith('peak'))assert.ok(report[key].last<=report[key].first,`${key} が増えた: ${report[key].first} → ${report[key].last}`);
 // 絶対値の上限（初期化時に付けたものだけ）。待機A〜C は ended・error×2・seeking、発話D は ended・error・seeking で計15。
 const end=samples[samples.length-1];
 assert.ok(report.speechListeners.max<=3,`speechVideo のリスナ ${report.speechListeners.max}`);// ended(テスト側)・error・seeking
 assert.ok(report.peakSpeechListeners.max<=5,`読み込み中の speechVideo のリスナ ${report.peakSpeechListeners.max}`);// + loadSpeech の loadeddata・error
 assert.ok(report.peakPendingTimeouts.max<=6,`発話中の未解除の setTimeout ${report.peakPendingTimeouts.max}`);
 assert.ok(report.videoListeners.max<=15,`video のリスナ ${report.videoListeners.max}`);
 assert.ok(report.docListeners.max<=3,`document のリスナ ${report.docListeners.max}`);
 assert.ok(report.windowListeners.max<=1,`window のリスナ ${report.windowListeners.max}`);
 assert.ok(report.elementListeners.max<=1,`要素のリスナ ${report.elementListeners.max}`);
 assert.equal(report.intervals.max,2,'tick と ping の setInterval だけ');
 assert.ok(report.pendingTimeouts.max<=3,`未解除の setTimeout ${report.pendingTimeouts.max}`);
 assert.equal(report.videos.max,4,'video 要素は待機A〜C と発話D の4つだけ');
 assert.equal(report.createdVideos.max,2,'生成した video 要素は待機B・C の2つだけ');
 assert.equal(report.liveBlobURLs.max,0,'Blob URL を作らない');
 assert.equal(report.connectedSources.max,0,'待機に戻ったとき音声ソースは切断済み');
 assert.equal(report.openSockets.max,1,'開いた WebSocket は1つだけ');
 assert.equal(report.diagListeners.max,1,'AITuberAvatarPlayer.listen(diag) は初期化時の1回だけ（診断は即送信でキューを持たない）');
 assert.ok(end.pendingTimeouts<=1,`最後に残った setTimeout ${end.pendingTimeouts}`);
});

test('tv-controller：既に見た発話IDの記録は 1000 件で古いものから消える',async()=>{
 const h=harness();
 h.idleVideo.play();
 await h.message({type:'hello',owner:true,generation:1,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3});
 await h.step(4);
 // 1件を準備中にしておき、以降の発話はすべて「再生中」で失敗させて seen にだけ積む。
 await h.message({type:'utterance',id:'hold',generation:1,mode:'fixed',url:'/a.wav'});
 for(let i=0;i<1200;i++)await h.message({type:'utterance',id:'x'+i,generation:1,mode:'fixed',url:'/a.wav'});
 const failedFor=id=>h.sends.filter(e=>e.type==='failed'&&e.id===id).length;
 assert.equal(failedFor('x0'),1);
 // x0 は追い出されているので、もう一度届けば処理される（無視されない）。直近の x1199 は重複として無視される。
 await h.message({type:'utterance',id:'x0',generation:1,mode:'fixed',url:'/a.wav'});
 await h.message({type:'utterance',id:'x1199',generation:1,mode:'fixed',url:'/a.wav'});
 assert.equal(failedFor('x0'),2,'1000 件を超えた古いIDが残っている');
 assert.equal(failedFor('x1199'),1,'直近のIDが消えている');
});
