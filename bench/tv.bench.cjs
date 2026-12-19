'use strict';
// TV画面（tv-controller.js・CRT の WebGL 描画）とチャット画面（chat-bridge.js・index.html の health）の
// 1回の処理あたりの呼び出し回数・DOM 書き込み回数・時間を、node の vm と DOM/WebGL のスタブで測る。
// ネットワーク・ブラウザ・GPU は使わない。時計は偽の時計で、乱数は固定seed。
// 使い方: node bench/tv.bench.cjs（BENCH_QUICK=1 で短縮）。最後の1行が JSON。
// tests/tv-perf.test.cjs からも harness を読み込んで、呼び出し記録の等価性を確かめる。

const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {performance:hostPerf}=require('node:perf_hooks');

const ROOT=path.join(__dirname,'..');
const read=file=>fs.readFileSync(path.join(ROOT,file),'utf8');
const TV_HTML='ブラウン管TV_配信プラットフォーム.html';

// 固定seedの乱数（mulberry32）。Math.random の代わりに vm に渡す。
function rng(seed=1){return ()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};}

// 文字列中の `function name(` から対応する閉じ括弧までを取り出す（文字列・テンプレートの中の括弧は数えない程度の簡易版）。
function extractFunction(src,name,optional=false){
 const re=new RegExp('(async\\s+)?function\\s+'+name+'\\s*\\(');
 const m=re.exec(src);
 if(!m){if(optional)return '';throw new Error('function not found: '+name);}
 return src.slice(m.index,matchBrace(src,src.indexOf('{',m.index))+1);
}
function matchBrace(src,start){
 let depth=0,quote=null;
 for(let i=start;i<src.length;i++){
   const c=src[i];
   if(quote){if(c==='\\'){i++;continue;}if(c===quote)quote=null;continue;}
   if(c==='"'||c==="'"||c==='`'){quote=c;continue;}
   if(c==='{')depth++;
   else if(c==='}'&&--depth===0)return i;
 }
 throw new Error('unbalanced braces');
}
function extractCRT(html){
 const start=html.indexOf('(function initCRT(){');
 if(start<0)throw new Error('initCRT not found');
 const end=html.indexOf('})();',matchBrace(html,html.indexOf('{',start))-1);
 return html.slice(start,end+5);
}

// ---- DOM のスタブ：プロパティの書き込みを数え、値の変化を記録する ----
function domRecorder(){
 const writes={},changes=[],all=[];
 let reads=0;
 function element(id,init={}){
   const values={textContent:'',className:'',checked:false,value:'',...init};
   const el={id,style:{},dataset:{},hidden:false,
     classList:{add(c){all.push([id,'classList.add',c]);},remove(c){all.push([id,'classList.remove',c]);}},
     addEventListener(){},removeEventListener(){},setAttribute(){},appendChild(child){(el.children??=[]).push(child);child.parentNode=el;},
     append(){},remove(){el.removed=true;},closest(){return null;}};
   for(const prop of ['textContent','className','checked','value']){
     Object.defineProperty(el,prop,{enumerable:true,
       get(){reads++;return values[prop];},
       set(v){
         v=prop==='checked'?!!v:String(v);
         writes[id+'.'+prop]=(writes[id+'.'+prop]||0)+1;all.push([id,prop,v]);
         if(values[prop]!==v)changes.push([id,prop,v]);
         values[prop]=v;
       }});
   }
   return el;
 }
 return {element,writes,changes,all,get reads(){return reads;},totalWrites(){return Object.values(writes).reduce((a,b)=>a+b,0);}};
}

// ---- 偽の時計とタイマー ----
function fakeClock(){
 let now=0,seq=0;const timers=new Map();
 const api={
   get now(){return now;},
   setTimeout(fn,ms=0,...args){const id=++seq;timers.set(id,{fn,at:now+Math.max(0,+ms||0),args});return id;},
   setInterval(fn,ms=0,...args){const id=++seq;timers.set(id,{fn,at:now+ms,every:ms,args});return id;},
   clearTimeout(id){timers.delete(id);},
   clearInterval(id){timers.delete(id);},
   // 時刻を target まで進め、期限の来たタイマーを時刻順に実行する。onRun(timer) で時間を測る。
   advance(target,onRun){
     for(;;){
       let next=null;
       for(const [id,t] of timers)if(t.at<=target&&(!next||t.at<next[1].at||(t.at===next[1].at&&id<next[0])))next=[id,t];
       if(!next)break;
       const [id,t]=next;now=t.at;
       if(t.every)t.at+=t.every;else timers.delete(id);
       if(onRun)onRun(t);else t.fn(...t.args);
     }
     now=target;
   },
 };
 return api;
}
const drain=()=>new Promise(resolve=>setImmediate(resolve));

// ---- tv-controller.js を vm で動かす ----
function tvHarness({source=read('web/tv-controller.js'),html=read(TV_HTML),search='',seed=7,probe=null,pong=true}={}){
 const dom=domRecorder(),clock=fakeClock(),sends=[],random=rng(seed);
 const ids=new Map();
 const $=id=>{if(!ids.has(id))ids.set(id,dom.element(id,id==='loop'?{checked:true}:{}));return ids.get(id);};
 const listeners=new Map();
 const sources=[];
 function makeVideo(id,duration){
   const handlers={};
   const v={id,duration,currentTime:0,playbackRate:1,readyState:4,videoWidth:1280,videoHeight:720,paused:true,ended:false,muted:false,seeking:false,src:id,style:{},
     parentElement:{appendChild(){}},
     addEventListener(type,fn){(handlers[type]??=[]).push(fn);},removeEventListener(type,fn){handlers[type]=(handlers[type]||[]).filter(f=>f!==fn);},
     dispatch(type){for(const fn of [...(handlers[type]||[])])fn({target:v});},
     play(){v.paused=false;v.ended=false;return Promise.resolve();},pause(){v.paused=true;},load(){},
   };
   return v;
 }
 const idleVideo=makeVideo('待機A：髪に触れて微笑むロゼ.mp4',3),speechVideo=makeVideo('待機D',4);
 let ctxState='running',ctxTime=0;
 class AudioContext{
   get state(){return ctxState;}
   get currentTime(){return ctxTime;}
   resume(){return Promise.resolve();}
   get destination(){return {};}
   decodeAudioData(){return Promise.resolve({duration:2});}
   createBufferSource(){const s={buffer:null,onended:null,connect(){},disconnect(){},start(at=ctxTime){s.at=at;},stop(){s.stopped=true;}};sources.push(s);return s;}
 }
 let socket=null;
 class WebSocket{
   static OPEN=1;
   constructor(url){this.url=url;this.readyState=1;socket=this;}
   send(data){
     sends.push(JSON.parse(data));
     if(pong&&JSON.parse(data).type==='ping')clock.setTimeout(()=>this.onmessage?.({data:JSON.stringify({type:'pong'})}),5);
   }
   close(){}
 }
 const document={hidden:false,
   createElement(){return makeVideo('clip'+(sandbox.videos.length),3);},
   addEventListener(type,fn){(listeners.get(type)??listeners.set(type,[]).get(type)).push(fn);},
 };
 const avatarPlayer={listen(){},noteGap(){},frameState(){return {};},render(){return {width:1,height:1,frameVersion:0};},blend(){},warm(){},catchingUp(){return false;},videoEvents(){return [];},load:async()=>({}),speech(){return {};}};
 const sandbox=vm.createContext({
   console,JSON,Math:Object.assign(Object.create(Math),{random}),Promise,Error,Set,Map,Number,String,Object,Array,
   URLSearchParams,queueMicrotask,
   location:{protocol:'http:',host:'tv.test',search},
   performance:{now:()=>clock.now},
   Date:class extends Date{constructor(...a){super(...(a.length?a:[1700000000000+clock.now]));}static now(){return 1700000000000+clock.now;}},
   setTimeout:clock.setTimeout,clearTimeout:clock.clearTimeout,setInterval:clock.setInterval,clearInterval:clock.clearInterval,
   fetch:async()=>({ok:true,arrayBuffer:async()=>new ArrayBuffer(8)}),
   AudioContext,WebSocket,document,$,
   idleVideo,speechVideo,video:idleVideo,videos:[idleVideo,speechVideo],
   speechFlag:false,speechReady:false,debugOn:false,debugClip:idleVideo,isVideo:true,pendingTransition:null,
   syncVideoSettings(){},
   AITuberProbe:probe?new Set(probe):undefined,
 });
 sandbox.window=sandbox;sandbox.addEventListener=()=>{};
 sandbox.globalThis=sandbox;
 // 画面の切り替えは HTML の switchVideo を簡略にしたもの（すぐに切り替え、表示を更新する）。
 sandbox.switchVideo=next=>{
   sandbox.window.AITuberTV?.beforeSwitch();
   if(sandbox.video!==next)sandbox.video.pause();
   next.currentTime=0;next.ended=false;next.paused=false;sandbox.video=next;sandbox.updateSpeechUI();
 };
 vm.runInContext(read('web/playback-core.js'),sandbox,{filename:'playback-core.js'});
 vm.runInContext(read('web/avatar-core.js'),sandbox,{filename:'avatar-core.js'});
 sandbox.AITuberAvatarPlayer=avatarPlayer;
 vm.runInContext([extractFunction(html,'setText',true),...['activeEditorClip','updateSpeechUI','onClipEnded'].map(n=>extractFunction(html,n))].join('\n')+'\nthis.activeEditorClip=activeEditorClip;this.updateSpeechUI=updateSpeechUI;this.onClipEnded=onClipEnded;',sandbox);
 vm.runInContext(source,sandbox,{filename:'tv-controller.js'});
 const tv=sandbox.AITuberTV;
 for(const v of [idleVideo,speechVideo])v.addEventListener('ended',()=>sandbox.onClipEnded(v));
 let tickTime=0,tickCount=0;
 // 1ステップ=25ms。再生中の動画の時刻と音声の時計を進め、終端・音声の終了を発火させる。
 async function step(n=1){
   for(let i=0;i<n;i++){
     const target=clock.now+25;
     ctxTime+=.025;
     for(const v of sandbox.videos)if(!v.paused&&!v.ended){
       v.currentTime=Math.min(v.duration,v.currentTime+.025*v.playbackRate);
       if(v.currentTime>=v.duration){v.ended=true;v.paused=true;v.dispatch('ended');}
     }
     for(const s of sources)if(s.at!=null&&!s.stopped&&!s.done&&ctxTime>=s.at+s.buffer.duration){s.done=true;s.onended?.();}
     clock.advance(target,t=>{
       if(t.every===25){const t0=hostPerf.now();t.fn();tickTime+=hostPerf.now()-t0;tickCount++;}
       else t.fn(...t.args);
     });
     await drain();
   }
 }
 async function message(event){socket.onmessage({data:JSON.stringify(event)});await drain();await drain();}
 return {sandbox,tv,dom,sends,step,message,idleVideo,speechVideo,
   setContext(state){ctxState=state;},
   stats(){return {tickTime,tickCount};},
   snapshotBytes(){return Buffer.byteLength(JSON.stringify(tv.snapshot()));}};
}

// 決まった台本で tv-controller を動かす。preview：プレビューTV。fixed：固定Dの発話1回。suspended：音声が止められたTV。
async function tvScenario(kind,opts={}){
 const h=tvHarness({...opts,search:kind==='preview'?'?preview=1':''});
 h.idleVideo.play();
 if(kind==='suspended')h.setContext('suspended');
 await h.message({type:'hello',owner:kind!=='preview',generation:1,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3});
 if(kind==='fixed'){
   await h.step(4);
   await h.message({type:'utterance',id:'u1',generation:1,mode:'fixed',url:'/a.wav'});
   await h.step(opts.steps??400);
 }else await h.step(opts.steps??400);
 return h;
}

// ---- CRT の WebGL 描画（HTML 内の initCRT）を vm で動かす ----
function crtHarness({html=read(TV_HTML),mode='video',frameMs=1000/60,resizeObserver=true,record=false,videoFps=0,videoFrameCallback=false,dpr=1,probe=null}={}){
 const counts={rect:0,uniform:0,texImage:0,texSubImage:0,viewport:0,clear:0,draw:0,calls:0};
 const uniformState=new Map(),uploads=[],contextOptions=[];
 // コンパイルしたシェーダーの本文（?probe=crt の切り替わりを見る）と、AITuberProbe の差し込み口。
 const shaders=[];
 let width=800,height=600,observer=null;
 const canvas={style:{},width:300,height:150,
   getBoundingClientRect(){counts.rect++;return {width,height,left:0,top:0,right:width,bottom:height};},
   getContext:(_,options)=>{contextOptions.push(options);return gl;}};
 const loc=name=>({name});
 const gl=new Proxy({TEXTURE_2D:1,RGBA:2,UNSIGNED_BYTE:3,TEXTURE0:4,ARRAY_BUFFER:5,STATIC_DRAW:6,FLOAT:7,TRIANGLE_STRIP:8,COLOR_BUFFER_BIT:9,
   VERTEX_SHADER:10,FRAGMENT_SHADER:11,COMPILE_STATUS:12,LINK_STATUS:13,TEXTURE_MIN_FILTER:14,TEXTURE_MAG_FILTER:15,LINEAR:16,TEXTURE_WRAP_S:17,TEXTURE_WRAP_T:18,CLAMP_TO_EDGE:19,
   UNPACK_FLIP_Y_WEBGL:20,BLEND:21,SRC_ALPHA:22,ONE_MINUS_SRC_ALPHA:23,
   getShaderParameter:()=>true,getProgramParameter:()=>true,getUniformLocation:(p,name)=>loc(name),getAttribLocation:()=>0,
   createShader:()=>({}),createProgram:()=>({}),createBuffer:()=>({}),createTexture:()=>({})},{
   get(target,key){
     if(key in target)return target[key];
     return (...args)=>{
       counts.calls++;
       if(/^uniform[1-4]/.test(key)){counts.uniform++;uniformState.set(args[0].name,args.slice(1));}
       else if(key==='texImage2D'){counts.texImage++;if(args.length===6){const src=args[5];texture=[src.id,src.currentTime??src.frameVersion??src.src];uploads.push([frame,...texture]);}}
       else if(key==='texSubImage2D'){counts.texSubImage++;const src=args[6];texture=[src.id,src.frameVersion];uploads.push([frame,...texture]);}
       else if(key==='shaderSource'){shaders.push(args[1]);}
       else if(key==='viewport'){counts.viewport++;uniformState.set('#viewport',args.slice(2));}
       else if(key==='clear'){counts.clear++;}
       else if(key==='drawArrays'){counts.draw++;}
     };
   }});
 let frame=0,now=0,texture=null;
 const rafs=[],trace=[];
 function video(id,duration){
   const listeners=new Map(),callbacks=new Map();
   let handle=0;
   const clip={id,src:id,currentTime:0,duration,readyState:4,videoWidth:1280,videoHeight:720,seeking:false,paused:false,style:{},
     play(){clip.paused=false;return Promise.resolve();},pause(){clip.paused=true;},
     addEventListener(type,fn){(listeners.get(type)??listeners.set(type,[]).get(type)).push(fn);},
     dispatch(type){for(const fn of listeners.get(type)??[])fn();},
     pendingFrameCallbacks(){return [...callbacks.values()];},
     present(presentedFrames){
       const pending=[...callbacks.values()];callbacks.clear();
       for(const fn of pending)fn(now,{presentedFrames});
     },
   };
   if(videoFrameCallback||videoFps){
     clip.requestVideoFrameCallback=fn=>{callbacks.set(++handle,fn);return handle;};
     clip.cancelVideoFrameCallback=id=>callbacks.delete(id);
   }
   return clip;
 }
 const idle=video('idle',3);
 const still={id:'still',complete:true,naturalWidth:1009,naturalHeight:804,src:'still.png'};
 const avatarCanvas={id:'avatar',width:640,height:480,frameVersion:0};
 const ctx=vm.createContext({
   Math,Number,Object,Float32Array,Uint8Array,Error,console:{warn(){},error(){}},
   performance:{now:()=>now},
   AITuberProbe:probe?new Set(probe):undefined,
   requestAnimationFrame:fn=>{rafs.push(fn);return rafs.length;},
   $:id=>id==='crtCanvas'?canvas:{style:{},textContent:''},
   state:{x:10,y:-149,scale:100,rotate:0,opacity:100,brightness:100,contrast:100,curvature:5,fillFeather:6,edgeSeam:3,vignette:38,corners:28,scan:0,scanDensity:3,depth:20,blur:5,focusX:50,focusY:36,focusRadius:37,reflection:14,frameBlur:0,grain:11,grainSize:2,grainMotion:35},
   spec:{x:1009,y:804},video:idle,videos:[idle],debugOn:false,debugClip:idle,isVideo:mode!=='still',still,mediaGeneration:0,
   saveActiveTransform(){},loadActiveTransform(){},updateSpeechUI(){},pendingTransition:null,
 });
 ctx.window={devicePixelRatio:dpr,AITuberTV:mode==='avatar'?{avatarFrame:()=>avatarCanvas}:undefined};
 if(resizeObserver)ctx.ResizeObserver=class{constructor(fn){this.fn=fn;observer=this;}observe(target){this.target=target;}disconnect(){}};
 const tracker=extractFunction(html,'createVideoFrameTracker',true);
 if(tracker)vm.runInContext(tracker+'\nconst videoFrames=createVideoFrameTracker();',ctx);
 vm.runInContext(['switchVideo','finishPendingTransition'].map(name=>extractFunction(html,name)).join('\n'),ctx);
 vm.runInContext(extractCRT(html),ctx,{filename:'initCRT'});
 // ブラウザの1コマ：rAF のコールバック → レイアウト → ResizeObserver の通知、の順。
 function deliverResize(){if(observer?.target)observer.fn([{target:canvas,contentRect:{width,height}}],observer);}
 deliverResize();
 let tickTime=0;
 let presentedFrames=0;
 function runFrame(){
   frame++;now+=frameMs;
   if(mode==='video'&&!idle.paused)idle.currentTime=(idle.currentTime+frameMs/1000)%idle.duration;
   const decoded=Math.floor((frame-1)*frameMs*videoFps/1000+1e-7)+1;
   if(videoFps&&decoded>presentedFrames){presentedFrames=decoded;idle.present(decoded);}
   if(mode==='avatar'&&frame%3===0)avatarCanvas.frameVersion++;
   const fns=rafs.splice(0);
   const t0=hostPerf.now();for(const fn of fns)fn(now);tickTime+=hostPerf.now()-t0;
   // そのコマで画面に出る内容：テクスチャの中身・時間に依存しない uniform・viewport。
   if(record)trace.push(JSON.stringify([texture,[...uniformState].filter(([k])=>k!=='frameTime'&&k!=='grainStep')]));
 }
 return {ctx,counts,uploads,uniformState,canvas,idle,still,trace,avatarCanvas,video,shaders,contextOptions,
   get now(){return now;},
   frame(n=1){for(let i=0;i<n;i++)runFrame();},
   resize(w,h){width=w;height=h;},
   deliverResize,
   setState(patch){Object.assign(ctx.state,patch);},
   effective(){return Object.fromEntries([...uniformState].filter(([k])=>k!=='frameTime'&&k!=='grainStep').map(([k,v])=>[k,[...v]]));},
   get tickTime(){return tickTime;}};
}

// 等価性を見るための決まった台本：途中で設定を変え、素材を切り替える。
function crtScenario(mode,opts={}){
 const c=crtHarness({mode,record:true,...opts});
 for(let f=1;f<=120;f++){
   if(f===40)c.setState({x:20,curvature:9,grain:0});
   if(f===70){c.ctx.mediaGeneration++;if(mode==='still')c.still.src='still2.png';}
   if(f===90)c.setState({scale:120,focusY:40});
   c.frame();
 }
 return c;
}

// ---- chat-bridge.js を vm で動かす ----
function chatHarness({source=read('web/chat-bridge.js')}={}){
 const dom=domRecorder(),clock=fakeClock();
 const log=dom.element('log');
 let socket=null,created=0;
 class WebSocket{constructor(){socket=this;}}
 const document={querySelector:s=>s==='#log'?log:null,createElement:()=>{created++;return dom.element('row'+created);}};
 const ctx=vm.createContext({console,JSON,Math,Promise,Error,Set,Map,Number,String,Object,Array,
   location:{protocol:'http:',host:'chat.test'},WebSocket,document,
   Date:class extends Date{static now(){return 1700000000000+clock.now;}},
   setTimeout:clock.setTimeout,setInterval:clock.setInterval,clearTimeout:clock.clearTimeout,
   fetch:async()=>({ok:false,json:async()=>[]})});
 ctx.window=ctx;
 vm.runInContext(source,ctx,{filename:'chat-bridge.js'});
 let intervalTime=0,intervals=0;
 return {dom,log,
   get created(){return created;},
   send(event){socket.onmessage({data:JSON.stringify(event)});},
   close(){socket.onclose();},
   advance(ms){clock.advance(clock.now+ms,t=>{const t0=hostPerf.now();t.fn(...t.args);if(t.every===1000){intervalTime+=hostPerf.now()-t0;intervals++;}});},
   stats(){return {intervalTime,intervals};}};
}
// 終わった発話 terminal 件・処理中 active 件を流し、1秒ごとの再描画を seconds 回まわす。
function chatScenario({terminal=40,active=3,seconds=60,source}={}){
 const h=chatHarness({source});
 const base=1700000000;
 h.send({type:'hello',generation:1});
 h.send({type:'tv_status',connected:true,ready:true});
 for(let i=0;i<terminal;i++)h.send({type:'speech_status',generation:1,id:'t'+i,phase:'completed',created_at:base});
 for(let i=0;i<active;i++)h.send({type:'speech_status',generation:1,id:'a'+i,phase:i%2?'synthesizing':'waiting',created_at:base,total:3,completed:1});
 const before=h.dom.totalWrites();
 for(let s=0;s<seconds;s++){
   h.advance(250);
   if(s%10===5)h.send({type:'tv_status',connected:true,ready:s%20===5});
   h.advance(750);
 }
 return {h,writes:h.dom.totalWrites()-before};
}

// ---- index.html の health ポーリング（pollHealth と表示の関数を取り出して動かす） ----
function healthHarness({html=read('web/index.html'),liveTps=false}={}){
 const dom=domRecorder();
 const statusEl=dom.element('status'),throughputEl=dom.element('throughput');
 let busy=false,tokens=0,clock=0;
 const names=['formatTps','buildConfirmedThroughputText','applyConfirmedThroughput','updateLiveThroughput','pollHealth'];
 const optional=['setText','setClassName'];
 const src=[...optional.map(n=>extractFunction(html,n,true)),...names.map(n=>extractFunction(html,n))].join('\n');
 const ctx=vm.createContext({Number,Math,String,JSON,
   Date:{now:()=>clock},
   fetch:async url=>({ok:true,json:async()=>url==='/health'?{busy,prompt_tokens_total:tokens,completion_tokens_total:tokens*2}:{data:[{max_model_len:32768}]}}),
   statusEl,throughputEl,lastTpsText:'— tok/s',healthPrev:null,liveTps});
 vm.runInContext(src+'\nthis.pollHealth=pollHealth;',ctx);
 return {dom,ctx,async poll(n){for(let i=0;i<n;i++){clock+=2000;if(i%5===4){busy=!busy;tokens+=7;}await ctx.pollHealth();}}};
}

function median(values){const s=[...values].sort((a,b)=>a-b);return s[s.length>>1];}

async function main(){
 const quick=process.env.BENCH_QUICK==='1';
 const reps=quick?3:5,steps=quick?400:1600,frames=quick?600:3000;
 const results={};
 const rec=(name,value,unit,better='lower')=>{results[name]={value:+value.toFixed(unit==='us'?3:3),unit,better};};
 const runs={};const push=(k,v)=>(runs[k]??=[]).push(v);
 for(let r=0;r<reps;r++){
   for(const kind of ['preview','suspended','fixed']){
     const h=await tvScenario(kind,{steps});
     const {tickTime,tickCount}=h.stats();
     push(`tv_${kind}_dom_writes_per_tick`,h.dom.totalWrites()/tickCount);
     push(`tv_${kind}_tick_us`,tickTime*1000/tickCount);
     if(kind==='fixed'){
       push('tv_fixed_sends_total',h.sends.length);
       push('tv_snapshot_bytes',h.snapshotBytes());
     }
   }
   for(const mode of ['video','still','avatar']){
     const c=crtHarness({mode});
     c.frame(frames);
     push(`crt_${mode}_layout_reads_per_frame`,c.counts.rect/frames);
     push(`crt_${mode}_uniform_calls_per_frame`,c.counts.uniform/frames);
     push(`crt_${mode}_tex_uploads_per_frame`,(c.counts.texImage+c.counts.texSubImage)/frames);
     push(`crt_${mode}_frame_us`,c.tickTime*1000/frames);
   }
   const video96=crtHarness({frameMs:1000/96,videoFps:60});
   video96.frame(96);
   push('crt_video_60fps_96ticks_uploads',video96.uploads.length);
   const chat=chatScenario({seconds:quick?60:600});
   push('chat_dom_writes_per_second',chat.writes/(quick?60:600));
   const st=chat.h.stats();push('chat_interval_us',st.intervalTime*1000/st.intervals);
   const health=healthHarness();await health.poll(quick?50:300);
   push('health_dom_writes_per_poll',health.dom.totalWrites()/(quick?50:300));
 }
 // 長時間稼働：終わった発話をたくさん流しても行・状態が 40 件前後で止まるか。
 const longRun=chatScenario({terminal:quick?500:5000,active:3,seconds:5});
 push('chat_rows_after_many_terminal',longRun.h.log.children.filter(r=>!r.removed).length);
 for(const [k,v] of Object.entries(runs)){
   const unit=k.endsWith('_us')?'us':k.endsWith('_bytes')?'bytes':'count';
   rec(k,median(v),unit);
 }
 for(const [k,v] of Object.entries(results))console.log(k.padEnd(40),v.value,v.unit);
 console.log(JSON.stringify({area:'tv',metrics:results}));
}

module.exports={tvHarness,tvScenario,crtHarness,crtScenario,chatHarness,chatScenario,healthHarness,extractFunction,extractCRT,read,TV_HTML};
if(require.main===module)main().catch(e=>{console.error(e);process.exit(1);});
