'use strict';
// 静止画アバターの素材読み込みとCanvas合成（背景 → 姿勢 → 口）。再生の時刻管理はtv-controller.jsが行う。
(function(){
 const {mouthLevels,mouthAt,gestureLead,poseAt,blinkAt}=AITuberAvatarCore;
 const characters=new Map();

 function loadImage(url){
   return new Promise((resolve,reject)=>{
     const img=new Image();
     img.onload=()=>img.decode().catch(()=>{}).then(()=>resolve(img));
     img.onerror=()=>reject(new Error(url));
     img.src=url;
   });
 }
 async function loadCharacter(manifestUrl){
   const response=await fetch(manifestUrl,{cache:'no-cache'});
   if(!response.ok)throw new Error('アバター素材一覧を読み込めません: '+manifestUrl);
   const manifest=await response.json();
   const base=new URL('.',new URL(manifestUrl,location.href));
   const entries=[['background',manifest.background]];
   for(const [name,pose] of Object.entries(manifest.poses||{})){
     entries.push(['pose:'+name,pose.image]);
     if(pose.eyes_closed)entries.push(['eyes:'+name,pose.eyes_closed]);
   }
   for(const [name,file] of Object.entries(manifest.mouths||{}))entries.push(['mouth:'+name,file]);
   const results=await Promise.allSettled(entries.map(([,file])=>file?loadImage(new URL(file,base).href):Promise.reject(new Error('missing'))));
   const images=new Map(entries.map(([key],i)=>[key,results[i].status==='fulfilled'?results[i].value:null]));
   const required=['background','pose:neutral','mouth:closed','mouth:half','mouth:open'];
   const missing=required.filter(key=>!images.get(key)).map(key=>key.replace(/^pose:/,'姿勢 ').replace(/^mouth:/,'口 ').replace('background','背景'));
   if(missing.length)throw new Error('アバター素材がありません: '+missing.join('、'));
   const poses={};
   for(const [name,pose] of Object.entries(manifest.poses)){
     // 身ぶり用の姿勢が欠けた場合は、その身ぶりだけを無効にする。
     if(images.get('pose:'+name))poses[name]={image:images.get('pose:'+name),eyes:images.get('eyes:'+name),mouth:pose.mouth};
   }
   const view=manifest.view||{x:0,y:0,...manifest.size};
   const canvas=document.createElement('canvas');
   canvas.width=view.width;canvas.height=view.height;canvas.frameVersion=0;
   return {manifest,view,poses,canvas,background:images.get('background'),
     mouths:{closed:images.get('mouth:closed'),half:images.get('mouth:half'),open:images.get('mouth:open')},lastKey:null};
 }
 function load(manifestUrl){
   if(!characters.has(manifestUrl))characters.set(manifestUrl,loadCharacter(manifestUrl).catch(error=>{characters.delete(manifestUrl);throw error;}));
   return characters.get(manifestUrl);
 }
 // 1回の発話の口の音量区間と、使える身ぶりだけに絞った予定を作る。
 function speech(character,gestures,buffer){
   const channels=Array.from({length:buffer.numberOfChannels},(_,i)=>buffer.getChannelData(i));
   const usable=gestures.filter(g=>g.gesture!=='neutral'&&character.poses[g.gesture]&&Number.isFinite(g.anchor));
   return {character,gestures:usable,levels:mouthLevels(channels,buffer.sampleRate),duration:buffer.duration,lead:gestureLead(usable),audioStart:null};
 }
 function frameState(item,position,now){
   const pose=item.speech?poseAt(item.speech.gestures,position,item.speech.duration):'neutral';
   const mouth=item.speech&&position<item.speech.duration?mouthAt(item.speech.levels,position):'closed';
   return {pose,mouth,eyesClosed:blinkAt(now)&&!!item.character.poses[pose].eyes};
 }
 function render(character,state){
   const key=state.pose+'|'+state.mouth+'|'+state.eyesClosed;
   if(key===character.lastKey)return character.canvas;
   const {canvas,view}=character,ctx=canvas.getContext('2d');
   const pose=character.poses[state.pose];
   ctx.setTransform(1,0,0,1,-view.x,-view.y);
   ctx.clearRect(view.x,view.y,view.width,view.height);
   ctx.drawImage(character.background,0,0,character.manifest.size.width,character.manifest.size.height);
   ctx.drawImage(state.eyesClosed?pose.eyes:pose.image,0,0,character.manifest.size.width,character.manifest.size.height);
   const r=pose.mouth;
   ctx.drawImage(character.mouths[state.mouth],r.x,r.y,r.width,r.height);
   character.lastKey=key;canvas.frameVersion++;
   return canvas;
 }
 // 待機動画のフレームの上にアバターを opacity で重ねる（切り替えのクロスフェード）。
 function blend(character,video,opacity){
   const out=character.blendCanvas??=Object.assign(document.createElement('canvas'),{width:character.canvas.width,height:character.canvas.height,frameVersion:0});
   const ctx=out.getContext('2d');
   ctx.globalAlpha=1;ctx.drawImage(video,0,0,out.width,out.height);
   ctx.globalAlpha=opacity;ctx.drawImage(character.canvas,0,0);
   ctx.globalAlpha=1;out.frameVersion++;
   return out;
 }
 // 切り替えの瞬間に初回描画の重さ（画像の展開など）が出ないよう、全部品を一度描いておく。
 function warm(character,video){
   for(const pose of Object.keys(character.poses))for(const eyesClosed of [false,true])for(const mouth of Object.keys(character.mouths))
     if(!eyesClosed||character.poses[pose].eyes)snapshot(render(character,{pose,mouth,eyesClosed}));
   snapshot(render(character,{pose:'neutral',mouth:'closed',eyesClosed:false}));
   if(video?.readyState>=2)snapshot(blend(character,video,.5));
 }
 // 描画命令は実際に使われるまで溜められるため、画像にして実行させる。
 function snapshot(canvas){
   if(typeof createImageBitmap==='function')createImageBitmap(canvas).then(bitmap=>bitmap.close(),()=>{});
 }
 window.AITuberAvatarPlayer={load,speech,frameState,render,blend,warm};
})();
