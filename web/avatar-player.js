'use strict';
// 静止画アバターの素材読み込みとCanvas合成。再生の時刻管理はtv-controller.jsが行う。
// 描画は 背景 → 姿勢（部品と顔：目・口）。姿勢は話の区切りとタグで選び、前の絵と重ねながら切り替える。
(function(){
 const {breathAt,mouthLevels,mouthShapes,shapeAt,gestureLead,eyesAt,timelineAt,poseTimeline}=AITuberAvatarCore;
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
   for(const [name,face] of Object.entries(manifest.faces||{})){
     for(const [state,file] of Object.entries(face.eyes||{}))entries.push([`eyes:${name}:${state}`,file]);
     for(const [state,file] of Object.entries(face.mouths||{}))entries.push([`mouth:${name}:${state}`,file]);
   }
   for(const [name,pose] of Object.entries(manifest.poses||{}))if(pose.image)entries.push(['pose:'+name,pose.image]);
   const results=await Promise.allSettled(entries.map(([,file])=>file?loadImage(new URL(file,base).href):Promise.reject(new Error('missing'))));
   const images=new Map(entries.map(([key],i)=>[key,results[i].status==='fulfilled'?results[i].value:null]));
   const required=['background','mouth:neutral:closed','mouth:neutral:half','mouth:neutral:open'];
   const missing=required.filter(key=>!images.get(key)).map(key=>key.replace(/^mouth:neutral:/,'口 ').replace('background','背景'));
   if(missing.length)throw new Error('アバター素材がありません: '+missing.join('、'));
   // 欠けた顔や姿勢の絵があれば、その姿勢だけを使わない。
   const faces={};
   for(const [name,face] of Object.entries(manifest.faces)){
     const mouths=Object.fromEntries(Object.keys(face.mouths||{}).filter(s=>images.get(`mouth:${name}:${s}`)).map(s=>[s,images.get(`mouth:${name}:${s}`)]));
     if(['closed','half','open'].some(s=>!mouths[s]))continue;
     const eyes=Object.fromEntries(Object.keys(face.eyes||{}).filter(s=>images.get(`eyes:${name}:${s}`)).map(s=>[s,images.get(`eyes:${name}:${s}`)]));
     faces[name]={eyes,mouths,mouth:face.mouth};
   }
   const poses={};
   for(const [name,pose] of Object.entries(manifest.poses)){
     if(!faces[pose.face]||pose.image&&!images.get('pose:'+name))continue;
     poses[name]={image:images.get('pose:'+name)||null,face:pose.face,in:pose.in,b:pose.b};
   }
   const tags=Object.fromEntries(Object.entries(manifest.tags||{}).map(([tag,names])=>[tag,names.filter(n=>poses[n])]).filter(([,names])=>names.length));
   const view=manifest.view||{x:0,y:0,...manifest.size};
   const canvas=document.createElement('canvas');
   canvas.width=view.width;canvas.height=view.height;canvas.frameVersion=0;
   return {manifest,view,faces,poses,tags,calm:(manifest.calm||['neutral']).filter(n=>poses[n]),
     canvas,background:images.get('background'),layers:new Map(),lastKey:null};
 }
 function load(manifestUrl){
   if(!characters.has(manifestUrl))characters.set(manifestUrl,loadCharacter(manifestUrl).catch(error=>{characters.delete(manifestUrl);throw error;}));
   return characters.get(manifestUrl);
 }
 // 1回の発話の口の音量区間と姿勢の予定を作る。使えないタグは除く。
 function speech(character,gestures,buffer){
   const channels=Array.from({length:buffer.numberOfChannels},(_,i)=>buffer.getChannelData(i));
   const cues=gestures.filter(g=>Number.isFinite(g.anchor)&&character.tags[g.gesture]);
   const levels=mouthLevels(channels,buffer.sampleRate),shapes=mouthShapes(channels,buffer.sampleRate),duration=buffer.duration;
   const timeline=poseTimeline(levels,duration,{poses:character.poses,tags:character.tags,calm:character.calm,cues,seed:Math.round(duration*997)});
   return {character,gestures:cues,levels,shapes,duration,timeline,lead:gestureLead(cues),audioStart:null};
 }
 // 顔に半目の絵がなければ、まばたきの半目の間も閉じた目にする。
 function eyesFor(character,pose,state){
   const eyes=character.faces[character.poses[pose].face].eyes;
   if(state==='half'&&!eyes.half)state='closed';
   return eyes[state]?state:'open';
 }
 function frameState(item,position,now){
   const speech=item.speech,playing=speech&&Number.isFinite(position)&&position<speech.duration;
   const pose=playing?timelineAt(speech.timeline,position):{name:'neutral',previous:'neutral',mix:1};
   const mouth=playing?shapeAt(speech.shapes,position):'closed';
   const eyes=eyesAt(now),c=item.character;
   return {pose:pose.name,previous:pose.previous,mix:pose.mix,breath:breathAt(now),mouth,eyes:eyesFor(c,pose.name,eyes),previousEyes:eyesFor(c,pose.previous,eyes)};
 }
 function blank(character){
   const {width,height}=character.manifest.size;
   return Object.assign(document.createElement('canvas'),{width,height});
 }
 // 口の形（closed・あいうえお）→ 口の絵。あは開いた口、えは半分の口。い・う・おの絵がない顔は近い口で代える。
 const MOUTH_IMAGE={a:'open',e:'half',i:'half',u:'half',o:'open'};
 function mouthImage(face,shape){
   return face.mouths[shape]||face.mouths[MOUTH_IMAGE[shape]]||face.mouths.closed;
 }
 // 姿勢の部品・口・目を1枚にまとめた絵。組み合わせごとに作り置く。
 function poseLayer(character,name,mouth,eyes){
   const key=name+'|'+mouth+'|'+eyes;
   let canvas=character.layers.get(key);
   if(canvas)return canvas;
   canvas=blank(character);
   const ctx=canvas.getContext('2d'),pose=character.poses[name],face=character.faces[pose.face],r=face.mouth,{width,height}=canvas;
   if(pose.image)ctx.drawImage(pose.image,0,0,width,height);
   // 口の部品の縁が目の近くまで届いても、目閉じが消えないよう目を後に描く。
   ctx.drawImage(mouthImage(face,mouth),r.x,r.y,r.width,r.height);
   if(eyes!=='open')ctx.drawImage(face.eyes[eyes],0,0,width,height);
   if(character.layers.size>=48)character.layers.delete(character.layers.keys().next().value);
   character.layers.set(key,canvas);
   return canvas;
 }
 // 前の絵 from と新しい絵 to を mix の割合で混ぜる（透明な部分も含めて正しく混ざるよう、加算で合成する）。nullは何もない絵。
 function mixed(canvas,from,to,mix){
   const ctx=canvas.getContext('2d');
   ctx.globalCompositeOperation='copy';
   if(from){ctx.globalAlpha=1-mix;ctx.drawImage(from,0,0,canvas.width,canvas.height);}
   else ctx.clearRect(0,0,canvas.width,canvas.height);
   if(to){ctx.globalCompositeOperation='lighter';ctx.globalAlpha=mix;ctx.drawImage(to,0,0,canvas.width,canvas.height);}
   ctx.globalCompositeOperation='source-over';ctx.globalAlpha=1;
   return canvas;
 }
 function render(character,state){
   const mix=state.mix??1,previous=state.previous??state.pose;
   const breath=state.breath??1;
   const key=[state.pose,previous,mix.toFixed(3),state.mouth,state.eyes,state.previousEyes,breath].join('|');
   if(key===character.lastKey)return character.canvas;
   const {canvas,view}=character,ctx=canvas.getContext('2d'),{width,height}=character.manifest.size;
   ctx.setTransform(1,0,0,1,-view.x,-view.y);
   ctx.clearRect(view.x,view.y,view.width,view.height);
   // 呼吸：下端の中央を中心に拡大・縮小する（背景の壁は無地なので人物だけが動いて見える）。
   ctx.setTransform(breath,0,0,breath,-view.x+width/2*(1-breath),-view.y+height*(1-breath));
   ctx.drawImage(character.background,0,0,width,height);
   const current=poseLayer(character,state.pose,state.mouth,state.eyes);
   ctx.drawImage(mix<1&&previous!==state.pose
     ?mixed(character.mixCanvas??=blank(character),poseLayer(character,previous,state.mouth,state.previousEyes??state.eyes),current,mix)
     :current,0,0,width,height);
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
 // 切り替えの瞬間に初回描画の重さ（画像の展開など）が出ないよう、部品を一度描いておく。
 function warm(character,video){
   const scratch=blank(character),ctx=scratch.getContext('2d');
   for(const f of Object.values(character.faces))for(const img of [...Object.values(f.eyes),...Object.values(f.mouths)])ctx.drawImage(img,0,0);
   for(const p of Object.values(character.poses))if(p.image)ctx.drawImage(p.image,0,0);
   snapshot(scratch);
   for(const mouth of ['closed','a','i','u','e','o'])snapshot(poseLayer(character,'neutral',mouth,'open'));
   snapshot(render(character,{pose:'neutral',mouth:'closed',eyes:'open'}));
   if(video?.readyState>=2)snapshot(blend(character,video,.5));
 }
 // 描画命令は実際に使われるまで溜められるため、画像にして実行させる。
 function snapshot(canvas){
   if(typeof createImageBitmap==='function')createImageBitmap(canvas).then(bitmap=>bitmap.close(),()=>{});
 }
 window.AITuberAvatarPlayer={load,speech,frameState,render,blend,warm};
})();
