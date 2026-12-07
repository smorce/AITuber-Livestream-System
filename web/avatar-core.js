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
 // 待機動画との切り替えで、アバターをどれだけ重ねるか（0は動画だけ、1はアバターだけ）。fadeがなければ1。
 const FADE_SECONDS=.2;
 function avatarOpacity(fade,now){
   if(!fade)return 1;
   const t=Math.min(1,Math.max(0,(now-fade.start)/FADE_SECONDS));
   return fade.direction==='in'?t:1-t;
 }
 const api={mouthLevels,mouthAt,gestureLead,poseAt,blinkAt,avatarOpacity,MOUTH_RATE,GESTURE_LEAD,GESTURE_HOLD,FADE_SECONDS};
 if(typeof module!=='undefined')module.exports=api;else root.AITuberAvatarCore=api;
})(typeof globalThis!=='undefined'?globalThis:this);
