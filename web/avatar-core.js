(function(root){
 'use strict';
 // 静止画アバターの時刻計算（realtime_anime_avatar_spec.md 6.2・6.3）。描画やWeb Audioには依存しない。
 const MOUTH_RATE=12,GESTURE_LEAD=.2,GESTURE_HOLD=.6;
 const THRESHOLDS={half:-42,open:-24};
 // 先頭からの区間長(秒)。まばたきは各区間の終わりに約120ms。
 const BLINK_GAPS=[3.2,4.6,2.6,5.4,3.9,2.9,4.9];
 const BLINK_CLOSED=.12;

 function mouthLevels(channels,sampleRate,thresholds=THRESHOLDS){
   const length=channels[0]?.length||0,levels=[];
   for(let i=0;;i++){
     const start=Math.round(i*sampleRate/MOUTH_RATE);
     if(start>=length)break;
     const end=Math.min(length,Math.round((i+1)*sampleRate/MOUTH_RATE));
     let sum=0;
     for(const data of channels)for(let j=start;j<end;j++)sum+=data[j]*data[j];
     const rms=Math.sqrt(sum/((end-start)*channels.length));
     const db=rms>0?20*Math.log10(rms):-Infinity;
     levels.push(db>=thresholds.open?'open':db>=thresholds.half?'half':'closed');
   }
   return levels;
 }
 function mouthAt(levels,position){
   if(!(position>=0))return 'closed';
   return levels[Math.floor(position*MOUTH_RATE)]||'closed';
 }
 // 母音の口：1/24秒ごとに、声のスペクトルの形（LPCの包絡）を母音の手本と比べて あ・い・う・え・お を選ぶ。
 // 手本は読み上げの声（Speech.cpp・基準音声）で伸ばした母音から作った、250〜4000Hzの20帯の包絡（平均を引いたdB）。
 const SHAPE_RATE=24,LPC_ORDER=10;
 const VOWEL_BANDS=Array.from({length:20},(_,i)=>250*Math.pow(16,i/19));
 const VOWELS={
   a:[-9.1,-8.9,-8.6,-8.2,-7.7,-6.9,-5.8,-4.3,-2,1.7,8.6,26.9,13.7,21.3,4,-4.8,-9.1,-9.7,-4.8,13.7],
   i:[1.7,2.2,2.7,3.3,3.7,3.5,2.3,.3,-2,-4.2,-6.3,-7.9,-9.1,-9.7,-9.4,-8,-4.9,1,12.9,27.8],
   u:[7.8,9.3,11.7,14.1,11.7,8.4,4.7,1.3,-1.5,-3.7,-5.3,-6,-5.1,-1.3,2.4,-8.4,-13.5,-15.1,-12.4,1],
   e:[-7.7,-7.3,-6.8,-6.1,-5.1,-3.6,-1.3,2.9,10.3,4.2,-2.1,-5.8,-8.1,-9,-8.4,-5.6,1.2,24,11.5,22.8],
   o:[-8.2,-7.9,-7.4,-6.8,-5.9,-4.6,-2.7,.1,4.9,17.3,15.4,9.9,18.6,5.1,-4.8,-9.8,-11.8,-10.5,-4.2,13.3],
 };
 function envelope(segment,sampleRate){
   // 約11kHzに間引き、高域を強調して窓を掛け、自己相関からLPC係数を求める（Levinson-Durbin）。
   const step=Math.max(1,Math.round(sampleRate/11025)),rate=sampleRate/step,n=Math.floor(segment.length/step),y=new Float64Array(n);
   for(let i=0;i<n;i++){let s=0;for(let j=0;j<step;j++)s+=segment[i*step+j];y[i]=s/step;}
   for(let i=n-1;i>0;i--)y[i]-=.63*y[i-1];
   for(let i=0;i<n;i++)y[i]*=.54-.46*Math.cos(2*Math.PI*i/(n-1));
   const R=new Float64Array(LPC_ORDER+1);
   for(let k=0;k<=LPC_ORDER;k++){let s=0;for(let i=k;i<n;i++)s+=y[i]*y[i-k];R[k]=s;}
   R[0]*=1.001;
   let a=new Float64Array(LPC_ORDER+1),err=R[0];a[0]=1;
   for(let i=1;i<=LPC_ORDER;i++){
     let acc=R[i];for(let j=1;j<i;j++)acc+=a[j]*R[i-j];
     const k=-acc/err,next=a.slice();
     for(let j=1;j<i;j++)next[j]=a[j]+k*a[i-j];
     next[i]=k;a=next;err*=1-k*k;
   }
   const env=VOWEL_BANDS.map(hz=>{
     const w=2*Math.PI*hz/rate;let re=0,im=0;
     for(let k=0;k<=LPC_ORDER;k++){re+=a[k]*Math.cos(w*k);im-=a[k]*Math.sin(w*k);}
     return -10*Math.log10(re*re+im*im);
   });
   const mean=env.reduce((s,x)=>s+x,0)/env.length;
   return env.map(x=>x-mean);
 }
 function vowelOf(segment,sampleRate){
   const env=envelope(segment,sampleRate);
   let best='a',dist=Infinity;
   for(const [vowel,ref] of Object.entries(VOWELS)){
     const d=env.reduce((s,x,i)=>s+(x-ref[i])**2,0);
     if(d<dist){dist=d;best=vowel;}
   }
   return best;
 }
 // 1コマだけの形（無音を含む）は前の形で埋める（先頭は次の形）。
 function smoothShapes(shapes){
   const out=shapes.slice();
   for(let i=0;i<out.length;i++){
     const single=(i===0||out[i-1]!==out[i])&&(i+1>=out.length||out[i+1]!==out[i]);
     if(single&&out.length>1)out[i]=i===0?out[1]:out[i-1];
   }
   return out;
 }
 function mouthShapes(channels,sampleRate,threshold=THRESHOLDS.half){
   const length=channels[0]?.length||0,mono=new Float32Array(length),shapes=[];
   for(const data of channels)for(let i=0;i<length;i++)mono[i]+=data[i]/channels.length;
   const span=Math.round(sampleRate*.04);
   for(let i=0;i*sampleRate/SHAPE_RATE<length;i++){
     const start=Math.round(i*sampleRate/SHAPE_RATE),segment=mono.subarray(start,Math.min(length,start+span));
     let sum=0;for(const v of segment)sum+=v*v;
     const db=segment.length?10*Math.log10(sum/segment.length):-Infinity;
     shapes.push(db>=threshold&&segment.length>=span/2?vowelOf(segment,sampleRate):'closed');
   }
   return smoothShapes(shapes);
 }
 function shapeAt(shapes,position){
   if(!(position>=0))return 'closed';
   return shapes[Math.floor(position*SHAPE_RATE)]||'closed';
 }
 function gestureLead(gestures){
   return gestures.reduce((lead,g)=>Math.max(lead,GESTURE_LEAD-g.anchor),0);
 }
 // gesturesは本文順。後から始まった身ぶりを優先し、その保持時間が過ぎたら通常姿勢に戻る。
 function poseAt(gestures,position,duration){
   if(position>=duration)return 'neutral';
   let current=null;
   for(const g of gestures){
     const start=g.anchor-GESTURE_LEAD;
     if(start<=position&&(!current||start>current.start))current={start,gesture:g.gesture};
   }
   return current&&position<current.start+GESTURE_HOLD?current.gesture:'neutral';
 }
 function blinkAt(t){
   const cycle=BLINK_GAPS.reduce((a,b)=>a+b,0);
   let rest=((t%cycle)+cycle)%cycle;
   for(const gap of BLINK_GAPS){
     if(rest<gap)return rest>=gap-BLINK_CLOSED;
     rest-=gap;
   }
   return false;
 }
 // まばたきの目の状態。閉じる前後40msは半目。
 const BLINK_HALF=.04;
 function eyesAt(t){
   if(blinkAt(t))return 'closed';
   return blinkAt(t+BLINK_HALF)||blinkAt(t-BLINK_HALF)?'half':'open';
 }

 // 絵の切り替え予定（timeline）は {name, start} の並び。先頭は start が -Infinity。
 // nameがnullの腕は「身ぶりなし」。前後の絵は LAYER_FADE 秒かけて重ねる。
 const LAYER_FADE=.08;
 function timelineAt(timeline,position){
   let i=0;
   while(i+1<timeline.length&&timeline[i+1].start<=position)i++;
   const entry=timeline[i];
   const mix=i===0?1:Math.min(1,(position-entry.start)/LAYER_FADE);
   return {name:entry.name,previous:mix<1?timeline[i-1].name:entry.name,mix};
 }
 // 同じ時刻の項目は後のものを残し、同じ名前が続く項目はまとめる。
 function tidy(entries){
   const out=[];
   for(const e of entries){
     if(out.length&&e.start<=out.at(-1).start)out.pop();
     if(!out.length||out.at(-1).name!==e.name)out.push({name:e.name,start:e.start});
   }
   return out;
 }
 // 話のまとまり：口が閉じた区間が PAUSE 秒以上続いたところで区切る。
 const PAUSE=.25;
 function phrases(levels){
   const out=[],step=1/MOUTH_RATE,gap=Math.round(PAUSE*MOUTH_RATE);
   let start=null,silent=0;
   levels.forEach((level,i)=>{
     if(level==='closed'){silent++;if(start!==null&&silent===gap){out.push({start,end:(i-gap+1)*step});start=null;}return;}
     if(start===null)start=i*step;
     silent=0;
   });
   if(start!==null)out.push({start,end:(levels.length-silent)*step});
   return out;
 }

 // 姿勢の予定：話の区切り（2つ目のまとまりから）とタグの位置で姿勢を選び、次の切り替えまで続ける。
 // poses[名前]={in:動き始めのコマ, b:保持中の小さな変化のコマ}、tags[タグ]=候補の姿勢、calm=タグのない区切りの候補。
 // タグの姿勢は対象語の GESTURE_LEAD 秒前に動き始めのコマから入る。区切りの直前（CUE_MERGE 秒以内）のタグは区切りを置き換える。
 // 話し終わりは音声の終わりまでに正面（neutral）へ戻る。seedで発話ごとに選び方を変える。
 const IN_SECONDS=.12,PHRASE_LEAD=.15,CUE_MERGE=.5,HOLD_SWITCH=1.2,END_LEAD=.05;
 function poseTimeline(levels,duration,{poses,tags={},calm=['neutral'],cues=[],seed=0}){
   const all=phrases(levels);
   if(!all.length)return [{name:'neutral',start:-Infinity}];
   const valid=cues.filter(c=>(tags[c.gesture]||[]).some(n=>poses[n]));
   const points=valid.map(c=>({t:c.anchor-GESTURE_LEAD,tag:c.gesture}));
   for(const p of all.slice(1)){
     const t=p.start-PHRASE_LEAD;
     if(!points.some(q=>q.tag&&Math.abs(q.t-t)<CUE_MERGE))points.push({t});
   }
   points.sort((a,b)=>a.t-b.t);
   const last=all.at(-1),end=Math.min(duration-IN_SECONDS-END_LEAD,last.end+.1);
   const used={},entries=[{name:'neutral',start:-Infinity}];
   let current='neutral',index=0;
   const hold=(name,from,to)=>{
     // 長く続く間は、完成形と小さな変化のコマを HOLD_SWITCH 秒ごとに入れ替える。
     const b=poses[name].b;
     for(let t=from+HOLD_SWITCH,i=1;b&&poses[b]&&t<to-.3;t+=HOLD_SWITCH,i++)entries.push({name:i%2?b:name,start:t});
   };
   points.filter(p=>p.t<end).forEach((p,i,list)=>{
     let name;
     if(p.tag){
       const options=tags[p.tag].filter(n=>poses[n]);
       name=options[(used[p.tag]=(used[p.tag]??-1)+1)%options.length];
     }else{
       const options=calm.filter(n=>poses[n]&&n!==current);
       if(!options.length)return;
       name=options[(seed+7*index++)%options.length];
     }
     let start=p.t;
     const enter=poses[name].in;
     if(enter&&poses[enter]&&name!==current){entries.push({name:enter,start});start+=IN_SECONDS;}
     entries.push({name,start});
     hold(name,start,list[i+1]?.t??end);
     current=name;
   });
   const leave=poses[current]?.in;
   if(leave&&poses[leave])entries.push({name:leave,start:end},{name:'neutral',start:end+IN_SECONDS});
   else entries.push({name:'neutral',start:end});
   return tidy(entries);
 }

 // 呼吸：絵全体を下端を中心に少しだけ拡大する倍率（1倍未満にすると端に隙間が出る）。描き直しを減らすため1000段階に丸める。
 const BREATH_PERIOD=4,BREATH_DEPTH=.003;
 function breathAt(t){
   return Math.round((1+BREATH_DEPTH*(1-Math.cos(2*Math.PI*t/BREATH_PERIOD))/2)*1000)/1000;
 }

 // 待機動画との切り替えで、アバターをどれだけ重ねるか（0は動画だけ、1はアバターだけ）。fadeがなければ1。
 const FADE_SECONDS=.2;
 function avatarOpacity(fade,now){
   if(!fade)return 1;
   const t=Math.min(1,Math.max(0,(now-fade.start)/FADE_SECONDS));
   return fade.direction==='in'?t:1-t;
 }
 const api={breathAt,mouthLevels,mouthAt,vowelOf,mouthShapes,smoothShapes,shapeAt,gestureLead,poseAt,blinkAt,eyesAt,timelineAt,phrases,poseTimeline,avatarOpacity,
   MOUTH_RATE,SHAPE_RATE,GESTURE_LEAD,GESTURE_HOLD,LAYER_FADE,IN_SECONDS,FADE_SECONDS};
 if(typeof module!=='undefined')module.exports=api;else root.AITuberAvatarCore=api;
})(typeof globalThis!=='undefined'?globalThis:this);
