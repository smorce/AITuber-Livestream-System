(function(root){
 'use strict';
 // 口パク比較で見比べる「口の合わせ方」。本番のコードは変えず、frameState の結果の口だけを差し替える。
 // source: 'frame' は今の本番（映っている体のコマに合わせる）、'audio' は音声の位置に合わせる。
 // lead: 口を音声より何秒先に出すか（'config' は config.toml の playback.mouth_lead）。
 // blip: false なら、開いた口に挟まれた1コマだけの閉じも浅くせずに閉じる。
 const VARIANTS=[
  {id:'A',name:'今のまま',detail:'口を映っている体のコマに合わせる。先に出さない（12-16 以降の本番）',source:'frame'},
  {id:'B',name:'音声に合わせる',detail:'口を音声の位置に合わせる。先に出さない',source:'audio',lead:0,blip:true},
  {id:'C',name:'音声＋先出し',detail:'口を音声に合わせ、mouth_lead 秒先に出す（12-16 より前の本番）',source:'audio',lead:'config',blip:true},
  {id:'D',name:'音声＋先出し＋しっかり閉じる',detail:'C に加え、音の切れ目の1コマの閉じも浅くせず閉じる',source:'audio',lead:'config',blip:false},
 ];
 const core=root.AITuberAvatarCore||(typeof require==='function'?require('../../web/avatar-core.js'):null);

 function plainMouth(speech,at){
  if(!(Number.isFinite(at)&&at<speech.duration))return {opening:1,mouth:'closed',previousMouth:'closed',mouthMix:1,jaw:0};
  const m=core.mouthMixAt(speech.shapes,at);
  return {opening:core.openingAt(speech.openings,at),mouth:m.mouth,previousMouth:m.previous,mouthMix:m.mix,jaw:speech.jaw?core.jawAt(speech.jaw,at):0};
 }
 // state は本番の frameState の結果。position は音声の位置（秒）。configLead は config の mouth_lead。
 function mouthFor(variant,speech,state,position,configLead){
  if(variant.source==='frame'||!speech)return state;
  const lead=variant.lead==='config'?configLead:variant.lead;
  const m=variant.blip?core.mouthState({...speech,mouthLead:lead},position):plainMouth(speech,position+lead);
  return {...state,opening:m.opening,mouth:m.mouth,previousMouth:m.previousMouth,mouthMix:m.mouthMix,jaw:m.jaw};
 }
 const api={VARIANTS,mouthFor};
 if(typeof module!=='undefined')module.exports=api;else root.LipsyncVariants=api;
})(typeof globalThis!=='undefined'?globalThis:this);
