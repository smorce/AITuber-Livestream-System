'use strict';

const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {performance}=require('node:perf_hooks');

const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const playerSource=read('web/avatar-player.js'),coreSource=read('web/avatar-core.js');
const manifest=JSON.parse(read('avatar/rose/manifest.json'));
const graph=JSON.parse(read('avatar/rose/videos/videos.json'));
const longest=graph.clips.reduce((a,b)=>a.duration>b.duration?a:b);
const manifestUrl='https://avatar.test/rose/manifest.json';

function harness({man=manifest,clips=graph,record=false,delay=0,failImage=()=>false}={}){
 const calls=[],loads=[],videos=[],timers=new Map(),storage=new Map();
 const counts={draws:0,transforms:0,canvas:0,video:0,image:0,writes:0,peakImages:0,peakTimers:0,peakWatches:0};
 const coreCalls={mouthPoseAt:0,mouthMatrix:0,mouthDraws:0,faceSpot:0};
 let now=0,nextTimer=0,nextWatch=0,inFlight=0,pendingWatches=0;
 const log=(...args)=>{if(record)calls.push(args);};
 const document={createElement(type){
   if(type==='canvas'){
     const id='canvas:'+ ++counts.canvas;
     const ctx={
       globalAlpha:1,globalCompositeOperation:'source-over',
       drawImage(source,...args){
         counts.draws++;
         if(record)log(id,'drawImage',source.id||source.src,this.globalAlpha,this.globalCompositeOperation,...args);
       },
       setTransform(...args){counts.transforms++;if(record)log(id,'setTransform',...args);},
       clearRect(...args){if(record)log(id,'clearRect',...args);},
       translate(...args){if(record)log(id,'translate',...args);},
       rotate(...args){if(record)log(id,'rotate',...args);},
       scale(...args){if(record)log(id,'scale',...args);},
       createRadialGradient(){return {addColorStop(){}};},
       fillRect(){},
     };
     return {id,width:300,height:150,getContext:()=>ctx};
   }
   const callbacks=new Map(),listeners=new Map(),id='video:'+ ++counts.video;
   const element={id,currentTime:0,readyState:2,seeking:false,paused:true,playbackRate:1,
     addEventListener(type,fn){listeners.set(type,[...(listeners.get(type)??[]),fn]);},
     fire(type){for(const fn of listeners.get(type)??[])fn({type,target:this});},
     play(){this.paused=false;return Promise.resolve();},
     pause(){this.paused=true;},
     removeAttribute(name){delete this[name];},load(){},
     requestVideoFrameCallback(fn){
       callbacks.set(++nextWatch,fn);
       counts.peakWatches=Math.max(counts.peakWatches,++pendingWatches);
       return nextWatch;
     },
     cancelVideoFrameCallback(handle){if(callbacks.delete(handle))pendingWatches--;},
     present(mediaTime){
       for(const [handle,fn] of [...callbacks]){
         if(!callbacks.delete(handle))continue;
         pendingWatches--;fn(now,{mediaTime});
       }
     },
   };
   if(record)videos.push(element);
   return element;
 }};
 const sandbox=vm.createContext({
   document,URL,location:{href:manifestUrl},window:{},performance:{now:()=>now},
   Date:class extends Date{constructor(){super(1700000000000+now);}static now(){return 1700000000000+now;}},
   console:{warn(...args){if(record)log('warn',...args);}},
   Image:class{
     constructor(){counts.image++;}
     decode(){return Promise.resolve();}
     set src(url){
       this.url=url;if(record)loads.push(url);
       counts.peakImages=Math.max(counts.peakImages,++inFlight);
       const complete=()=>{inFlight--;if(failImage(url))this.onerror();else this.onload();};
       if(delay)setTimeout(complete,delay);else queueMicrotask(complete);
     }
     get src(){return this.url;}
   },
   fetch:async url=>({ok:true,json:async()=>structuredClone(String(url)===manifestUrl?man:clips)}),
   sessionStorage:{
     getItem:key=>storage.get(key)??null,
     setItem(key,value){counts.writes++;storage.set(key,value);},
   },
   setTimeout(fn,ms){
     timers.set(++nextTimer,{fn,at:now+ms});
     counts.peakTimers=Math.max(counts.peakTimers,timers.size);
     return nextTimer;
   },
 });
 vm.runInContext(coreSource,sandbox,{filename:'avatar-core.js'});
 const core=sandbox.AITuberAvatarCore;
 for(const key of Object.keys(coreCalls)){
   const fn=core[key];
   core[key]=(...args)=>{coreCalls[key]++;return fn(...args);};
 }
 vm.runInContext(playerSource,sandbox,{filename:'avatar-player.js'});
 return {player:sandbox.window.AITuberAvatarPlayer,core,calls,loads,videos,counts,coreCalls,storage,
   get pendingWatches(){return pendingWatches;},
   advance(t){now=t;for(const [id,timer] of timers)if(timer.at<=now){timers.delete(id);timer.fn();}},
 };
}

function audio(seconds=6){
 const sampleRate=16000,samples=new Float32Array(seconds*sampleRate);
 let seed=12345;
 for(let i=0;i<samples.length;i++){
   seed=(Math.imul(seed,1664525)+1013904223)>>>0;
   samples[i]=(Math.sin(2*Math.PI*220*i/sampleRate)*.2+(seed/2**32-.5)*.01)*(i%(sampleRate/2)<sampleRate/3);
 }
 return {duration:seconds,sampleRate,numberOfChannels:1,getChannelData:()=>samples};
}

async function bench(){
 const metrics={};
 const put=(name,value,unit='ms')=>{metrics[name]={value:+value.toFixed(4),unit,better:'lower'};};
 const measure=fn=>{const start=performance.now();fn();return performance.now()-start;};
 const median=values=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
 const cold=[],startup=[],firstDraw=[],coldPose=[];
 const coldGraph={...graph,clips:[longest]};
 const videoManifest={...manifest,background:'background.png',faces:{neutral:manifest.faces.neutral},poses:{neutral:manifest.poses.neutral}};
 for(let i=0;i<9;i++){
   const h=harness({man:videoManifest,clips:coldGraph,delay:4});
   const start=performance.now(),character=await h.player.load(manifestUrl);
   startup.push(performance.now()-start);
   const state=h.player.frameState({character},-Infinity,0);
   const before=h.coreCalls.mouthPoseAt;
   firstDraw.push(measure(()=>h.player.render(character,state)));
   coldPose.push(before);
   const raw=structuredClone(longest),fn=h.core.mouthPoseAt;
   cold.push(measure(()=>fn(raw,0)));
 }
 put('longest_steady_frames_cold_ms',median(cold));
 put('longest_first_render_ms',median(firstDraw));
 metrics.pose_calls_before_first_render={value:median(coldPose),unit:'count',better:'higher'};
 put('stub_startup_ms',median(startup));

 const h=harness();
 const character=await h.player.load(manifestUrl);
 const speech=h.player.speech(character,[],audio());
 const item={character,speech};
 const clip=character.video.graph.clips[speech.plan[0].clip];
 const drawFrames=process.env.BENCH_QUICK==='1'?12000:36000;
 const runVideo=()=>{
   for(let i=0;i<drawFrames;i++){
     const t=(i%384)/96;
     h.advance(i*1000/96);
     const state=h.player.frameState(item,t,t);
     const e=character.video.graph.clips[state.clip].elements[state.slot];
     e.currentTime=state.time;
     if(i%2===0)e.present(state.time);
     h.player.render(character,state);
   }
 };
 runVideo();
 const before={...h.counts,...h.coreCalls};
 put('video_frame_us',measure(runVideo)*1000/drawFrames,'us');
 for(const key of ['draws','transforms','canvas','video','mouthPoseAt','mouthMatrix','mouthDraws','faceSpot']){
   put('video_'+key+'_per_1000_frames',((h.counts[key]??h.coreCalls[key])-before[key])*1000/drawFrames,'count');
 }

 const s=harness({man:{...manifest,videos:null}});
 const still=await s.player.load(manifestUrl);
 const stillItem={character:still,speech:s.player.speech(still,[],audio())};
 const runStill=speaking=>{
   for(let i=0;i<drawFrames;i++){
     const t=(i%480)/96;
     s.player.render(still,s.player.frameState(speaking?stillItem:{character:still},speaking?t:-Infinity,t));
   }
 };
 runStill(true);runStill(false);
 put('still_speaking_frame_us',measure(()=>runStill(true))*1000/drawFrames,'us');
 put('still_idle_frame_us',measure(()=>runStill(false))*1000/drawFrames,'us');

 const plan=[{clip:speech.plan[0].clip,slot:0,offset:0,start:0,end:4}];
 const state={clip:plan[0].clip,slot:0,plan,hold:false,rate:1,time:0,at:0,mouth:'a',previousMouth:'closed',mouthMix:.6,opening:.8,jaw:.8,breath:1};
 h.player.render(character,{...state,slot:1,hold:true});
 const hourFrames=3600*96;
 const previousWrites=h.counts.writes;
 put('diagnostics_hour_ms',measure(()=>{
   for(let i=0;i<hourFrames;i++){
     h.advance(i*1000/96);
     const phase=i%192;
     state.slot=Math.floor(i/384)%2;
     const element=clip.elements[state.slot];
     element.seeking=phase>=96&&phase<126;
     element.currentTime=state.time=phase/96;
     if(!element.seeking&&i%2===0)element.present(state.time);
     if(i%144===0)h.player.noteGap(character,(i%5+2)/10);
     h.player.render(character,state);
     if(i===hourFrames/12-1){
       put('diagnostics_five_minute_events',h.player.videoEvents().length,'count');
       put('diagnostics_five_minute_stalls',character.video.stalls?.length??0,'count');
       put('diagnostics_five_minute_storage_bytes',Buffer.byteLength(h.storage.get('aituber.videoEvents')??''),'bytes');
     }
   }
 }));
 const stalls=character.video.stalls;
 put('diagnostics_hour_events',h.player.videoEvents().length,'count');
 put('diagnostics_hour_stalls',stalls?.length??0,'count');
 put('diagnostics_hour_storage_bytes',Buffer.byteLength(h.storage.get('aituber.videoEvents')??''),'bytes');
 put('diagnostics_hour_storage_writes',h.counts.writes-previousWrites,'count');
 put('diagnostics_peak_timers',h.counts.peakTimers,'count');
 put('diagnostics_peak_callbacks',h.counts.peakWatches,'count');
 h.player.render(character,{...state,hold:true});
 put('diagnostics_pending_callbacks_after_hold',h.pendingWatches,'count');
 console.log(JSON.stringify({area:'avatar-player',metrics}));
}

module.exports={harness,audio,manifest,graph,longest,manifestUrl};
if(require.main===module)bench().catch(error=>{console.error(error);process.exitCode=1;});
