(function(root){
 'use strict';
 // 口パク比較で見比べる「口の合わせ方」。本番のコードは変えず、frameState の結果の口だけを差し替える。
 // source: 'frame' は旧本番（映っている体のコマに合わせる）、'audio' は音声の位置に合わせる。
 // lead: 口を音声より何秒先に出すか（'config' は config.toml の playback.mouth_lead）。
 // blip: false なら、開いた口に挟まれた1コマだけの閉じも浅くせずに閉じる。
 const VARIANTS=[
  {id:'A',name:'旧本番',detail:'口を映っている体のコマに合わせる。先に出さない（beda69a）',source:'frame'},
  {id:'B',name:'音声に合わせる',detail:'口を音声の位置に合わせる。先に出さない',source:'audio',lead:0,blip:true},
  {id:'C',name:'音声＋先出し',detail:'口を音声に合わせ、mouth_lead 秒先に出す（12-16 より前の本番）',source:'audio',lead:'config',blip:true},
  {id:'D',name:'音声＋先出し＋しっかり閉じる',detail:'C に加え、音の切れ目の1コマの閉じも浅くせず閉じる',source:'audio',lead:'config',blip:false},
  {id:'E',name:'改良後の本番',detail:'音声に合わせ、母音と音節で縦横を調整',source:'production'},
  {id:'F',name:'文と音声',detail:'モーラと音の山谷から口を決める',source:'text'},
 ];
 const core=root.AITuberAvatarCore||(typeof require==='function'?require('../../web/avatar-core.js'):null);

 // main beda69a の displayedTime と frameState の口時刻。旧トラックは静止画用に残る同版の関数で作る。
 function oldPosition(speech,position,now){
  const video=speech.character?.video,watch=video?.frameWatch;
  if(!watch?.fresh||watch.element!==video.active||!Number.isFinite(position)||position>=speech.duration)return position;
  const at=position+speech.lead,shown=core.videoAt(speech.plan,at);
  if(shown.hold||video.graph.clips[shown.clip]?.elements?.[shown.slot??0]!==watch.element)return position;
  const time=core.shownTime(watch,watch.element,now,core.videoFrameTime);
  const planned=Number.isFinite(time)?core.planTimeAt(shown,at,time):null;
  return planned==null?position:Math.min(position,planned-speech.lead);
 }
 function prepareSpeech(variant,speech,buffer,moras){
  if(variant.source==='production')return speech;
  const channels=Array.from({length:buffer.numberOfChannels},(_,i)=>buffer.getChannelData(i));
  if(variant.source==='text'){
   if(!moras?.length)return speech;
   const track=core.videoMouthTrack(channels,buffer.sampleRate,moras);
   return {...speech,...track,jaw:core.jawTrack(track.shapes,track.openings)};
  }
  const {shapes,openings}=core.mouthTrack(channels,buffer.sampleRate);
  const jaw=core.jawTrack(shapes,openings,core.mouthAliases(speech.character.video.graph.mouths));
  return {...speech,shapes,openings,jaw,widths:null,quiet:null,contour:null};
 }
 function plainMouth(speech,at){
  if(!(Number.isFinite(at)&&at<speech.duration))return {opening:1,mouth:'closed',previousMouth:'closed',mouthMix:1,jaw:0};
  const m=core.mouthMixAt(speech.shapes,at);
  return {opening:core.openingAt(speech.openings,at),mouth:m.mouth,previousMouth:m.previous,mouthMix:m.mix,jaw:speech.jaw?core.jawAt(speech.jaw,at):0};
 }
 // state は本番の frameState の結果。position は音声の位置（秒）。configLead は config の mouth_lead。
 function mouthFor(variant,speech,state,position,configLead,now){
  if(variant.source==='production'||variant.source==='text'||!speech)return state;
  if(variant.source==='frame')return {...state,...core.mouthState(speech,oldPosition(speech,position,now))};
  const lead=variant.lead==='config'?configLead:variant.lead;
  const m=variant.blip?core.mouthState({...speech,mouthLead:lead},position):plainMouth(speech,position+lead);
  return {...state,opening:m.opening,mouth:m.mouth,previousMouth:m.previousMouth,mouthMix:m.mouthMix,jaw:m.jaw};
 }
 const api={VARIANTS,mouthFor,prepareSpeech};
 if(typeof module!=='undefined')module.exports=api;else root.LipsyncVariants=api;
})(typeof globalThis!=='undefined'?globalThis:this);
