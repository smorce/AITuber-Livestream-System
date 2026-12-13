(function(root){
 'use strict';
 function chooseIdle(available,previous,random=Math.random){
   if(!available.length)return null;
   const choices=available.filter(x=>x!==previous);
   const pool=choices.length?choices:available;
   return pool[Math.floor(random()*pool.length)];
 }
 class PlaybackState{
   constructor(config={}){this.config={audio_lead:.15,off_lead:.2,...config};this.cancel();}
   prepare(id,duration){this.id=id;this.duration=duration;this.lead=Math.min(this.config.audio_lead,duration*.25);this.phase='prepared';this.flag=false;this.done=false;}
   start(){this.phase='playing';this.flag=true;}
   audioEnded(id=this.id){if(id!==this.id)return;this.done=true;this.flag=false;this.phase='draining';}
   canIdle(){return !this.id||this.done;}
   shouldOff(audioRemaining,clipRemaining){return audioRemaining<=this.config.off_lead&&clipRemaining>audioRemaining+.05;}
   cancel(){this.id=null;this.phase='idle';this.flag=false;this.done=true;}
 }
 // 再生中の定期処理の間隔（gapMs）が空きすぎたかを判定する。
 // アバターは毎フレーム音声の出力時刻から絵を決め直すため、音声時計（audioAdvanceMs）が
 // 間隔の半分以上進んでいる短い引っかかりは許す。音声時計が止まっている、または長い停止は止める。
 function schedulerStalled(gapMs,audioAdvanceMs,{avatar=false,limit=300,avatarLimit=1500}={}){
   if(gapMs<=limit)return false;
   if(!avatar||gapMs>avatarLimit)return true;
   return !(audioAdvanceMs>=gapMs*.5);
 }
 const api={PlaybackState,chooseIdle,schedulerStalled};
 if(typeof module!=='undefined')module.exports=api;else root.AITuberPlayback=api;
})(typeof globalThis!=='undefined'?globalThis:this);
