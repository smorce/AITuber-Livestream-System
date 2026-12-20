'use strict';
// 静止画アバターの素材読み込みとCanvas合成。再生の時刻管理はtv-controller.jsが行う。
// 描画は 背景 → 姿勢（部品と顔：目・口）。姿勢は話の区切りとタグで選び、前の絵と重ねながら切り替える。
(function(){
 const {bodyMotion,gazeTimeline,gazeAt,mouthLevels,mouthTrack,videoMouthTrack,openingAt,mouthState,gestureLead,eyesAt,timelineAt,poseTimeline,videoSpeech,videoAt,videoPreseeks,videoSkipsIn,videoStall,stallProbe,bufferedAhead,traceRows,markRows,TRACE_SPAN,videoEventLog,switchLag,frameLag,shownTime,videoFrameTime,homeReturn,videoSeekPlan,jawTrack,videoBreath,faceSpot,faceWeights,mouthPoseAt,mouthMatrix}=AITuberAvatarCore;
 const characters=new Map();
 // 止まりの切り分けスイッチ（テレビのページが URL の ?probe= で入れる）。指定がなければ常に false。
 const probing=name=>!!globalThis.AITuberProbe?.has?.(name);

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
     // face のない姿勢は中割のコマ（口を閉じ目を開けた絵だけを、短い間だけ出す）。
     if(pose.face&&!faces[pose.face]||pose.image&&!images.get('pose:'+name))continue;
     poses[name]={image:images.get('pose:'+name)||null,face:pose.face,in:pose.in,b:pose.b};
   }
   const tags=Object.fromEntries(Object.entries(manifest.tags||{}).map(([tag,names])=>[tag,names.filter(n=>poses[n])]).filter(([,names])=>names.length));
   const view=manifest.view||{x:0,y:0,...manifest.size};
   const canvas=document.createElement('canvas');
   canvas.width=view.width;canvas.height=view.height;canvas.frameVersion=0;
   return {manifest,view,faces,poses,tags,calm:(manifest.calm||['neutral']).filter(n=>poses[n]),
     canvas,background:images.get('background'),layers:new Map(),lastKey:null,
     video:manifest.videos?await loadVideos(new URL(manifest.videos,base)).catch(error=>{console.warn(error.message+'（静止画で話します）');return null;}):null};
 }
 // キーフレーム動画（tools/build_avatar_videos.py の videos.json）。口の絵は読み込んでおき、動画は使う分だけ読む。
 async function loadVideos(url){
   const response=await fetch(url,{cache:'no-cache'});
   if(!response.ok)throw new Error('キーフレーム動画の一覧を読み込めません: '+url);
   const graph=await response.json();
   // 同じファイルの口（ロゼの い・う・お・半分）は同じ画像を共有する（同じ絵かを画像の一致で判定するため）。
   const mouths={},images=new Map();
   const entries=Object.entries(graph.mouths||{}).map(([shape,file])=>[shape,new URL(file,url).href]);
   // 並列に読み始め、結果は一覧順に待つ。失敗したら後続の完了を待たずに静止画へ切り替える。
   for(const [,href] of entries)if(!images.has(href))images.set(href,loadImage(href).then(image=>({image}),error=>({error})));
   for(const [shape,href] of entries){
     const {image,error}=await images.get(href);
     if(error)throw error;
     mouths[shape]=image;
   }
   if(!mouths.closed)throw new Error('キーフレーム動画の口の絵がありません: 口 closed');
   for(const clip of graph.clips)clip.src=new URL(clip.file,url).href;
   const rest=graph.clips.findIndex(c=>c.from===graph.home);
   if(rest<0)throw new Error('待機（'+graph.home+'）から出る動画がありません');
   const tags=Object.fromEntries(Object.values(graph.keyframes).flat().map(tag=>[tag,[tag]]));
  const video={graph,mouths,tags,rest,active:null,loaded:[]};
  // 待機から出る動画は最初の身ぶりですぐ使うので先に読む。
  graph.clips.forEach((clip,i)=>{if(clip.from===graph.home)openClip(clipElement(video,i),clip);});
  return video;
 }
 // 読み込んだ動画は新しく使った順に VIDEO_KEEP 本まで残し、古いものは手放す（全部の組み合わせを持つと重いため）。
 // 1本の動画に再生器を2つまで持つ（slot。同じ動画をまた使うときは、もう一方を前もって次の位置へ合わせておく）。
 const VIDEO_KEEP=40;
 // 発話の準備で動画を読み始める範囲（予定の今から何秒先まで）。長い発話でも、同時に読み込む本数を数本に抑える。
 // 予定の全部を一度に読み始めると、再生中の動画の読み込みと取り合いになり、readyState が 2 に落ちてコマが届かなくなる
 // （2026-12-17 の長い発話の止まり）。読み始めが遅れても、実際に使うのは数秒後なので間に合う。
 const VIDEO_LOAD_AHEAD=4;
 // Chrome は使っていない動画を休ませ、デコーダーを手放す。休んだまま切り替えると、その瞬間に作り直しが入り、
 // 描画が止まることがある。頭出しから VIDEO_WAKE 秒たった動画は、同じ位置へでも seek を出して先に起こしておく。
 const VIDEO_WAKE=4,wokenAt=new WeakMap();
 function clipElement(video,index,slot=0){
   const clip=video.graph.clips[index];
   video.loaded=[index,...video.loaded.filter(i=>i!==index)];
   const first=!clip.elements;
   clip.elements??=[];
   if(!clip.elements[slot]){
     // src はまだ入れない（再生器を作っただけでは読み込みは始まらない）。読み込みは openClip で始める。
     const element=clip.elements[slot]=Object.assign(document.createElement('video'),{muted:true,playsInline:true});
     // 映っている再生器がデータ待ちになった回数（止まりの記録に添える）。
     element.addEventListener('waiting',()=>{if(video.active===element){video.waits=(video.waits??0)+1;mark(5,1);}});
     mark(6,1);
     // 初めて使う前に、全コマの口座標の平滑化を済ませる。
     if(first&&clip.frames?.length)mouthPoseAt(clip,0);
   }
   for(const old of video.loaded.splice(VIDEO_KEEP)){
     const c=video.graph.clips[old];
     c.elements=c.elements.map(e=>{
       if(!e||e===video.active)return e;
       video.awake?.delete(e);e.removeAttribute('src');e.load();return undefined;
     });
   }
   return clip.elements[slot];
 }
 // 動画の読み込みを始める（src を入れて preload を auto にする）。入れたら true。
 // clip.src は絶対 URL なので、要素の src（属性を解決した値）とそのまま比べられる。
 function openClip(element,clip){
   if(element.src===clip.src)return false;
   element.preload='auto';element.src=clip.src;
   return true;
 }
 // 追い出すときに映っていたので残した再生器は、映らなくなった時点で、そのクリップが loaded に無ければ手放す
 // （そのままだと、そのクリップをまた使うまで読み込んだまま残る）。
 function releaseStale(video,element){
   if(!element)return;
   const index=video.graph.clips.findIndex(c=>c.elements?.includes(element));
   if(index<0||video.loaded.includes(index))return;
   const c=video.graph.clips[index];
   c.elements=c.elements.map(e=>e===element?undefined:e);
   video.awake?.delete(element);element.removeAttribute('src');element.load();
 }
 function load(manifestUrl){
   if(!characters.has(manifestUrl))characters.set(manifestUrl,loadCharacter(manifestUrl).catch(error=>{characters.delete(manifestUrl);throw error;}));
   return characters.get(manifestUrl);
 }
 // 1回の発話の口の音量区間と姿勢の予定を作る。使えないタグは除く。mouthLead は口だけを先に進める秒数。
 function speech(character,gestures,buffer,mouthLead=0,moras=null){
   const channels=Array.from({length:buffer.numberOfChannels},(_,i)=>buffer.getChannelData(i));
   const tags=character.video?character.video.tags:character.tags;
   const cues=gestures.filter(g=>Number.isFinite(g.anchor)&&tags[g.gesture]);
   const levels=mouthLevels(channels,buffer.sampleRate),{shapes,openings,widths,quiet,contour}=character.video?videoMouthTrack(channels,buffer.sampleRate,moras):mouthTrack(channels,buffer.sampleRate),duration=buffer.duration;
   // キーフレーム動画：タグの言葉の時刻にそのキーフレームへ着くよう動画をつなぐ。身ぶりは遅れて出るので先行はしない。
   // 最初の身ぶりが間に合わなければ、話し始めを lead 秒遅らせる。予定の時刻は動き出し（音声の lead 秒前）が 0。
   // 話し終わりに待機へ戻りきっていなければ、end まで動画を流してから待機動画に戻す。
   if(character.video){
     const {lead,plan}=videoSpeech(character.video.graph,cues,duration);
     for(const s of plan)clipElement(character.video,s.clip,s.slot);
     // 読み始めるのは予定の始めから VIDEO_LOAD_AHEAD 秒までに入る区間だけ（残りは近づいてから openClip する）。
     preseek(character.video,plan,-Infinity,VIDEO_LOAD_AHEAD);
     character.video.loadTo=VIDEO_LOAD_AHEAD;
     const end=Math.max(duration,plan[plan.length-1].end-lead);
     // 動画は音声と同時に口を動かす。身ぶりの準備時間だけを確保する。
     return {character,gestures:cues,levels,shapes,openings,widths,quiet,contour,jaw:jawTrack(shapes,openings),duration,end,plan,lead,mouthLead:0,audioStart:null};
   }
   const seed=Math.round(duration*997);
   const timeline=poseTimeline(levels,duration,{poses:character.poses,tags:character.tags,calm:character.calm,cues,seed});
   return {character,gestures:cues,levels,shapes,openings,gaze:gazeTimeline(levels,duration,seed),duration,timeline,lead:gestureLead(cues),mouthLead,audioStart:null};
 }
 // 起こした動画も、待機中の動画が多いと切り替えの前にまた休まされるので、速度 0 の再生状態で待たせておく。
 function keepAwake(video,element){
   if(element===video.active||video.awake.has(element))return;
   video.awake.add(element);element.playbackRate=0;element.play().catch(()=>{});
 }
 function letSleep(video){
   for(const element of video.awake??[])if(element!==video.active)element.pause();
   video.awake?.clear();
 }
 // 使う再生器を、次に使う位置へ前もって合わせる（前の発話で最後まで流した動画も、毎回合わせ直す）。
 // 発話の始めは全部の区間、切り替えのたびに after 秒より後の区間。映っている動画は飛ばさない（warm で待機の絵に切り替えてから、もう一度合わせる）。
 // until 秒より後に始まる区間はまだ読み始めない（同時に読み込む本数を増やさない）。
 function preseek(video,plan,after,until=Infinity){
   const now=performance.now()/1000,held=video.awake??=new Set();
   let count=0;
   for(const {clip,slot,offset} of videoPreseeks(plan,after,until)){
     const element=clipElement(video,clip,slot);
     if(openClip(element,video.graph.clips[clip]))wokenAt.set(element,now);
     const asleep=!held.has(element)&&now-(wokenAt.get(element)??-Infinity)>=VIDEO_WAKE;
     if(element!==video.active&&!element.seeking&&(asleep||Math.abs(element.currentTime-offset)>1e-3)){element.currentTime=offset;wokenAt.set(element,now);count++;}
     keepAwake(video,element);
   }
   if(count)mark(1,count);
 }
 // 予定が進んだら、次に使う区間の読み込みをその少し前から始める。同じ範囲を何度も合わせ直さないよう、
 // 読み始めた先（loadTo）から VIDEO_LOAD_AHEAD の半分だけ進むまでは何もしない。
 function loadAhead(video,plan,at){
   if(!plan||!Number.isFinite(at))return;
   if(video.loadTo!=null&&at<=video.loadTo-VIDEO_LOAD_AHEAD/2)return;
   preseek(video,plan,at,at+VIDEO_LOAD_AHEAD);
   video.loadTo=at+VIDEO_LOAD_AHEAD;
 }
 // 目の絵：まばたきを優先し、開いている間は目線（left・right・down）の絵があれば使う。
 // 顔に半目の絵がなければ、まばたきの半目の間も閉じた目にする。顔のない中割のコマは絵のまま。
 function eyesFor(character,pose,state,gaze){
   const face=character.poses[pose].face;
   if(!face)return 'open';
   const eyes=character.faces[face].eyes;
   if(state==='open')return eyes[gaze]?gaze:'open';
   if(state==='half'&&!eyes.half)state='closed';
   return eyes[state]?state:'open';
 }
function frameState(item,position,now){
   const speech=item.speech,playing=speech&&Number.isFinite(position)&&position<speech.duration;
   const video=item.character.video;
   // 体の予定と口の形は音声から進め、貼り付け位置だけ表示中のコマから取る。
   const at=video&&speech?position+speech.lead:null;
   const shown=at==null?null:videoAt(speech.plan,at);
   const {opening,mouth,previousMouth,mouthMix,jaw}=mouthState(speech,position);
   if(video){
     // あごは口の開きに合わせ、胸の呼吸は予定の始めから終わりまで（両端で0）。
     const breath=speech&&Number.isFinite(position)?videoBreath(position+speech.lead,speech.plan[speech.plan.length-1].end):0;
     const home=speech&&Number.isFinite(position)?homeReturn(video.graph,speech.plan,at,position>=speech.duration):null;
     if(!speech)return {clip:video.rest,slot:0,time:video.graph.clips[video.rest].in??0,hold:true,rate:1,
       opening,mouth,previousMouth,mouthMix,jaw,breath,homing:false,homeDone:false};
     return {clip:shown.clip,slot:shown.slot,time:shown.time,hold:shown.hold,rate:shown.rate,plan:speech.plan,at,
       settle:Math.min(1,Math.max(0,(position-speech.duration)/.55)),
       audioEnd:speech.duration+speech.lead,
       opening,mouth,previousMouth,mouthMix,jaw,lipWidth:openingAt(speech.widths,position),breath,homing:!!home,homeDone:!!home?.done};
   }
   const pose=playing?timelineAt(speech.timeline,position):{name:'neutral',previous:'neutral',mix:1};
   const eyes=eyesAt(now),gaze=playing?gazeAt(speech.gaze,position):'camera',c=item.character;
   const motion=playing?bodyMotion(now,position,speech.duration):{scale:1,angle:0};
   return {pose:pose.name,previous:pose.previous,mix:pose.mix,scale:motion.scale,angle:motion.angle,opening,mouth,previousMouth,mouthMix,gaze,
     eyes:eyesFor(c,pose.name,eyes,gaze),previousEyes:eyesFor(c,pose.previous,eyes,gaze)};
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
 // 閉じた口で元の唇を覆い、同じ中心に発話中の口を重ねる。
 function drawMouth(ctx,image,closed,shape,x,y,w,h,opening){
   if(shape==='closed'||opening===1){ctx.drawImage(image,x,y,w,h);return;}
   if(opening<1)ctx.drawImage(closed,x,y,w,h);
   ctx.drawImage(image,x,y+h*(1-opening)/2,w,h*opening);
 }
 function poseLayer(character,name,mouth,eyes,opening=1){
   const key=name+'|'+mouth+'|'+eyes+'|'+opening;
   let canvas=character.layers.get(key);
   if(canvas)return canvas;
   canvas=blank(character);
   const ctx=canvas.getContext('2d'),pose=character.poses[name],face=character.faces[pose.face],{width,height}=canvas;
   if(pose.image)ctx.drawImage(pose.image,0,0,width,height);
   if(face){
     // 口の部品の縁が目の近くまで届いても、目閉じが消えないよう目を後に描く。
     const r=face.mouth;
     drawMouth(ctx,mouthImage(face,mouth),face.mouths.closed,mouth,r.x,r.y,r.width,r.height,opening);
     if(eyes!=='open')ctx.drawImage(face.eyes[eyes],0,0,width,height);
   }
   if(character.layers.size>=64)character.layers.delete(character.layers.keys().next().value);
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
 // 96fps専用の試作。前の絵に戻せる範囲に表示時刻を制限し、長い停止は引きずらない。
 function bodyPhase(prev,el,clip,i,t,rate){
   const next={el,clip,i,t,target:i-.4,weight:0};
   if(!prev||prev.el!==el||prev.clip!==clip)return next;
   const step=i-prev.i,dt=t-prev.t;
   if(step<1||step>2||!(dt>0&&dt<25))return next;
   const target=prev.target+dt*.096*rate;
   if(Math.abs(target-next.target)>1)return next;
   next.target=target+.04*(next.target-target);
   next.weight=Math.min(.5,Math.max(0,(i-next.target)/step));
   return next;
 }
 function phaseRenderer(width,height){
   const canvas=document.createElement('canvas');
   canvas.width=width;canvas.height=height;
   const gl=canvas.getContext('webgl',{alpha:false,antialias:false,depth:false});
   if(!gl)return null;
   const program=gl.createProgram();
   function shader(type,source){
     const s=gl.createShader(type);
     gl.shaderSource(s,source);gl.compileShader(s);gl.attachShader(program,s);gl.deleteShader(s);
   }
   shader(gl.VERTEX_SHADER,'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}');
   shader(gl.FRAGMENT_SHADER,`
    precision highp float;
    uniform sampler2D current,prior;
    uniform vec2 size,mouth;
    uniform float weight;
    void main(){
      vec2 pos=vec2(gl_FragCoord.x,size.y-gl_FragCoord.y);
      vec2 uv=pos/size;
      vec3 a=texture2D(current,uv).rgb;
      vec3 b=texture2D(prior,uv).rgb;
      vec3 d=abs(a-b);
      // 位置の異なる輪郭や口周辺には過去の画素を持ち込まない。
      float w=weight*(1.-smoothstep(.08,.26,max(max(d.r,d.g),d.b)));
      w*=smoothstep(54.,78.,distance(pos,mouth));
      gl_FragColor=vec4(mix(a,b,w),1.);
    }`);
   gl.linkProgram(program);
   if(!gl.getProgramParameter(program,gl.LINK_STATUS))return null;
   gl.useProgram(program);
   gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
   gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
   const loc=gl.getAttribLocation(program,'p');
   gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,2,gl.FLOAT,false,0,0);
   const uniform=name=>gl.getUniformLocation(program,name);
   gl.uniform2f(uniform('size'),width,height);
   gl.uniform1i(uniform('current'),0);gl.uniform1i(uniform('prior'),1);
   const weight=uniform('weight'),mouth=uniform('mouth');
   const textures=[0,1].map(()=>{
     const tex=gl.createTexture();
     gl.bindTexture(gl.TEXTURE_2D,tex);
     for(const p of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])gl.texParameteri(gl.TEXTURE_2D,p,gl.CLAMP_TO_EDGE);
     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
     gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,width,height,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
     return tex;
   });
   let prev;
   return function filter(frame,el,clip,time,t,pose){
     if(gl.isContextLost())throw new Error('Body filter context lost');
     const p=bodyPhase(prev,el,clip,Math.round(time*96),t,el.playbackRate);
     prev=el.paused?null:p;
     filter.weight=prev?p.weight:0;
     textures.reverse();
     gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,textures[1]);
     gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,textures[0]);
     gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,gl.RGBA,gl.UNSIGNED_BYTE,frame);
     if(!prev||!p.weight)return frame;
     gl.uniform1f(weight,p.weight);gl.uniform2f(mouth,pose.x,pose.y);
     gl.drawArrays(gl.TRIANGLES,0,3);
     return canvas;
   };
 }
 // 通知が同じでも動画は先へ進む。絵と座標は取得した1枚から決める。
 function drawBody(character,video,clip,element,frameNow){
   const {canvas}=character;
   let frame;
   if(typeof VideoFrame==='function'){
     try{frame=new VideoFrame(element);}catch{/* 取得できないときは従来の描画に戻す。 */}
   }
   try{
     const exact=Number.isFinite(frame?.timestamp);
     const shown=exact?frame.timestamp/1e6:shownTime(video.frameWatch,element,frameNow);
     if(video.poseElement===element&&video.poseClip===clip&&video.poseTime===shown&&video.poseExact===exact)return;
     video.bodyFrame??=blank(character);
     video.framePose=mouthPoseAt(clip,shown);
     let source=exact?frame:element;
     if(probing('phase')&&exact&&frame.displayWidth===480&&frame.displayHeight===480&&clip.fps===96&&!video.phaseFailed){
       try{
         video.phase??=phaseRenderer(480,480);
         if(!video.phase)video.phaseFailed=true;
         else source=video.phase(frame,element,clip,shown,document.timeline.currentTime,video.framePose);
       }catch{video.phaseFailed=true;}
     }
     video.bodyFrame.getContext('2d').drawImage(source,0,0,canvas.width,canvas.height);
     video.frameMatrix=mouthMatrix(video.framePose,0,0);
     video.frameWeights=faceWeights(clip,shown);
     video.cheekCenter=null;
     video.poseElement=element;video.poseTime=shown;video.poseClip=clip;video.poseExact=exact;
   }finally{frame?.close();}
 }
 // キーフレーム動画のコマを描き、口の絵をそのコマの顔の位置に重ねる。動画は予定の時刻に合わせて流す。
 function renderVideo(character,state){
   const video=character.video,clip=video.graph.clips[state.clip],slot=state.slot??0,element=clip.elements?.[slot]||clipElement(video,state.clip,slot);
   // 切り替えでも、近い位置なら飛ばずに流し始める（読み込み済みの動画は 0 秒の位置にあり、飛ぶと少し待たされる）。
   // 切り替えたら、映らなくなった再生器も含めて、この先で使う再生器を次の位置へ合わせておく。
   if(video.active!==element){
     mark(2,state.clip);
     // 前の動画が同じ発話の予定位置まで進んでいなかったら記録する（映像が飛んで見える原因を調べるため）。
     const lag=video.active?switchLag(video.planned,video.active.currentTime,state.plan):0;
     if(lag)noteVideo({type:'switch',clip:video.planned.file,next:clip.file,seconds:+lag.toFixed(3),planned:+video.planned.time.toFixed(3),current:+video.active.currentTime.toFixed(3)},video.active);
     // 切り替えで映らなくなった再生器の測りかけの seek は捨てる（後で描けたときに所要時間を長く測らないよう）。
     const left=seekTimes.get(video.active);
     if(left)left.start=null;
     const previous=video.active;
     previous?.pause();video.active=element;video.awake?.delete(element);
     releaseStale(video,previous);
     openClip(element,clip);
     if(Math.abs(element.currentTime-state.time)>VIDEO_SEEK||videoSkipsIn(clip,element.currentTime,state.time))element.currentTime=state.time;
   }
   // 予定が進んだら、この先で使う再生器を、使う少し前から読み始める（長い発話でも同時に読む本数を増やさない）。
   loadAhead(video,state.plan,state.at);
   if(!state.plan)letSleep(video);
   if(state.hold){
     if(!element.paused)element.pause();
     if(!element.seeking&&Math.abs(element.currentTime-state.time)>.03)element.currentTime=state.time;
   }else if(state.homeDone&&element.currentTime>=state.time){
     // 戻りの予定の終わり（out）に着いたら、その先の素材は流さない。
     if(!element.paused)element.pause();
   }else{
     // 少しのずれは速さを変えて追いつき、大きくずれたときだけ飛ぶ（飛ぶ間にもずれるので、飛び続けて止まって見えないように）。
     // 音声後の待機への戻りで遅れたときは飛ばずに追いつく（homeReturn）。
     const drift=state.time-element.currentTime;
     // 使う範囲より前の止まったコマにいるなら、ずれが小さくても飛ぶ（前もって合わせられなかったとき）。
     // drift 起因の seek は直近の所要時間ぶん先へ飛び、出してから（終えたらそこから）VIDEO_SEEK_COOLDOWN 秒は大きすぎない遅れなら飛ばない（videoSeekPlan）。
     const seek=element.seeking?null:videoSeekPlan(drift,{homing:state.homing,skips:videoSkipsIn(clip,element.currentTime,state.time),time:state.time,clip,
       cost:seekTimes.get(element)?.cost??null,since:seekSince(element)},VIDEO_SEEK,VIDEO_SEEK_COOLDOWN);
     if(seek){
       // 同じ動画を流している途中の大きな補正だけを記録する（切り替え時の頭出し・止めている間は数えない）。
       if(Math.abs(drift)>VIDEO_SEEK)noteVideo({type:'seek',clip:clip.file,seconds:+Math.abs(drift).toFixed(3),planned:+state.time.toFixed(3),current:+element.currentTime.toFixed(3)},element);
       element.currentTime=seek.time;
       if(seek.drift)mark(3,drift);
       const times=seekTimes.get(element)??{cost:null,done:null};
       times.start=performance.now()/1000;times.drift=seek.drift;
       // 冷却は seek を出した時から数える（終えても次のコマが出てこない間に、同じ遅れで飛び直さないように）。
       if(seek.drift)times.done=times.start;
       seekTimes.set(element,times);
     }
     const rate=state.rate*(1+Math.max(-VIDEO_CATCH,Math.min(VIDEO_CATCH,drift)));
     if(Math.abs(element.playbackRate-rate)>.01)element.playbackRate=rate;
     if(element.paused)element.play().catch(()=>{});
   }
   const planned=video.planned??={};
   planned.file=clip.file;planned.time=state.time;planned.hold=!!state.hold;planned.plan=state.plan;planned.homing=!!state.homing;
   const frameNow=performance.now()/1000;
   watchFrames(video,element,clip,state,frameNow);
   // シーク中も、最後に描けた素の映像とその口座標を使って、音声側の口だけ描き直す。
   const {canvas}=character,ctx=canvas.getContext('2d'),stuckClip=video.frameClip,stuckAt=video.frameTime;
   let drawn=false;
   if(element.readyState>=2&&!element.seeking){
     // 止まりの記録（stalls）は今までどおり currentTime の変化で見る。
     if(video.frameElement!==element||video.frameTime!==element.currentTime){
       drawn=true;
       // 流している間の seek が済んで新しいコマを描けたら、所要時間と終えた時刻を残す。
       const times=seekTimes.get(element);
       if(times?.start!=null){
         const now=performance.now()/1000;
         times.cost=now-times.start;times.start=null;
         if(times.drift)times.done=now;
       }
       video.frameElement=element;video.frameTime=element.currentTime;video.frameClip=clip;
     }
     drawBody(character,video,clip,element,frameNow);
   }
   // 体の映像が止まっていたら、どこで何秒止まったかを残す（再現しにくい止まりを調べるため）。
   if(!!state.homing!==!!video.homing){video.homing=!!state.homing;if(state.homing)mark(8,1);}
   const now=performance.now()/1000;
   (video.trace??=[]).push({at:now,cur:element.currentTime,planned:state.time,ready:element.readyState,rate:element.playbackRate,seeking:element.seeking,paused:element.paused,drawn});
   while(video.trace[0].at<now-TRACE_SPAN)video.trace.shift();
   const stalling=video.stall?.since!=null;
   video.stall=videoStall(video.stall,{now:performance.now()/1000,drawn,playing:!!state.plan&&!state.hold});
   // 止まっている間の再生器の様子（最も悪いとき）と、最後にコマが描けてからの waiting の回数を数える
   // （waiting は止まりに気づく前の描画の間に届くことがある。数え直しは記録の後）。
   if(video.stall.since!=null){
     if(!stalling)video.probe=null;
     video.probe=stallProbe(video.probe,{rate:element.playbackRate,ready:element.readyState,ahead:bufferedAhead(element.buffered,element.currentTime),paused:element.paused});
   }
   if(video.stall.ended&&stuckClip){
     const probe=video.probe,q=element.getVideoPlaybackQuality?.();
     const record={seconds:+video.stall.ended.toFixed(3),file:stuckClip.file,stuckAt:+stuckAt.toFixed(3),next:clip.file,planned:+state.time.toFixed(3),current:+element.currentTime.toFixed(3),
       rate:+probe.rate.toFixed(3),ready:probe.ready,ahead:+probe.ahead.toFixed(3),paused:probe.paused,waits:(video.waits??0)-video.stallWaits,network:element.networkState,
       elements:video.graph.clips.reduce((n,c)=>n+(c.elements?.filter(Boolean).length??0),0),...(q&&{dropped:q.droppedVideoFrames,total:q.totalVideoFrames}),
       trace:traceRows(video.trace,now),marks:markRows(marks,now),at:new Date().toISOString()};
     video.stalls=video.stalls?.slice(1-VIDEO_STALL_LOG)??[];
     video.stalls.push(record);
     const {file,at,...fields}=record;
     videoListener?.('stall',{clip:file,...fields},Date.now());
     console.warn('アバターの体の映像が止まりました',record);
   }
   if(drawn)video.stallWaits=video.waits??0;
   if(!video.bodyFrame)return renderStill(character,state,'neutral','open');
   ctx.setTransform(1,0,0,1,0,0);
   ctx.drawImage(video.bodyFrame,0,0);
   const mouthPose=moveFace(character,ctx,state);
   paintVideoLips(ctx,video,mouthPose,state);
   ctx.globalAlpha=1;ctx.setTransform(1,0,0,1,0,0);
   character.lastKey=null;canvas.frameVersion++;
   return canvas;
 }
 function paintVideoLips(ctx,video,mouthPose,state){
   // 発話後だけ、待機姿勢の近くで残る追跡の揺れを抑える。
   // 口の位置だけでなく、線の高さに効く倍率と傾きも一緒に戻す。
   if(state.settle>0&&state.mouth==='closed'){
     const clip=video.graph.clips[video.rest];
     const home=video.restMouth??=mouthPoseAt(clip,clip.in??0);
     // うなずきの途中を静止と誤認しないよう、表示コマの前後0.25秒も見る。
     const distance=p=>Math.hypot(p.x-home.x,p.y-home.y);
     let span=distance(mouthPose);
     for(let i=-6;i<=6&&span<5;i++){
       if(i)span=Math.max(span,distance(mouthPoseAt(video.poseClip,video.poseTime+i/24)));
     }
     const t=Math.min(1,Math.max(0,(5-span)/2));
     if(t>0){
       const k=t*t*(3-2*t);
       const u=state.settle;
       let start=home;
       if(u<1){
         const end=videoAt(state.plan,state.audioEnd);
         start=mouthPoseAt(video.graph.clips[end.clip],end.time);
         if(distance(start)>4)start=mouthPose;
       }
       const ease=u*u*(3-2*u);
       const mix=key=>{
         const target=start[key]+(home[key]-start[key])*ease;
         return mouthPose[key]+(target-mouthPose[key])*k;
       };
       const pose={x:mix('x'),y:mix('y'),scale:mix('scale'),angle:mix('angle')};
       return paintMouthLayers(ctx,video,mouthMatrix(pose,0,0),pose,state);
     }
   }
   paintMouthLayers(ctx,video,video.frameMatrix,mouthPose,state);
 }
 function paintMouthLayers(ctx,video,matrix,mouthPose,state){
   const mix=state.mouthMix??1,opening=state.opening??1;
   const previous=mouthImage(video,state.previousMouth),current=mouthImage(video,state.mouth);
   const fade=mix<1&&previous!==current;
   // 閉じ口の線と幅の異なる母音を重ねると、線の両端が孤立する。
   if(fade&&(state.mouth==='closed'||state.previousMouth==='closed')){
     const shape=mix<.5?state.previousMouth:state.mouth;
     drawVideoMouth(ctx,video,matrix,mouthPose,mouthImage(video,shape),shape,1,opening,state.lipWidth);
     return;
   }
   if(fade)drawVideoMouth(ctx,video,matrix,mouthPose,previous,state.previousMouth,1,opening,state.lipWidth);
   drawVideoMouth(ctx,video,matrix,mouthPose,current,state.mouth,fade?mix:1,opening,state.lipWidth);
 }
 function drawVideoMouth(ctx,video,matrix,pose,image,shape,alpha,opening,width=1){
   const {width:w,height:h}=image,c=matrix[0],s=matrix[1];
   ctx.globalAlpha=alpha;
   // 回転と拡大は表示中のコマで共有し、画像サイズとあごの移動をここで反映する。
   ctx.setTransform(c,s,matrix[2],c,pose.x+.5-c*w/2+s*h/2,pose.y+.5-s*w/2-c*h/2);
   // 元動画の笑顔は閉じ口より広い。線のない肌の帯で左右の口角まで先に覆う。
   // 中間コマでは下の口を残すため、下地は最初の一回だけ描く。
   if(alpha===1)ctx.drawImage(video.mouths.closed,w*.36,h*.6,w*.28,h*.1,w*.24,h*.08,w*.52,h*.67);
   if(shape==='closed'){width=1;opening=1;}
   opening=Math.max(.34,opening);
   const pivot=.5-.125*Math.min(1,Math.max(0,(.75-opening)/.25,(opening-1.15)/.4));
   // 拡大しても下地の肌色が顎に届かないよう、描画先の範囲で切り取る。
   const left=w*(1-width)/2,top=h*pivot*(1-opening);
   const x=Math.max(left,w*.27),y=Math.max(top,h*.08);
   const dw=Math.min(left+w*width,w*.73)-x,dh=Math.min(top+h*opening,h*.82)-y;
   ctx.drawImage(image,(x-left)/width,(y-top)/opening,dw/width,dh/opening,x,y,dw,dh);
 }
 // 動画の上で、右の頬の下（画面の右。左の頬は手が触れる身ぶりがあるので動かさない）と、胸（服の中のボタンのまわり）を少しずらす。
 // 位置は口の枠の中心から、基準の絵の画素で（口の大きさ・傾きに合わせる）。手で隠れているコマ（faceWeights）は動かさない。
 // 顎先は輪郭と首の影が一体なので変形せず、口と頬だけを発声に合わせて下げる。
 const FACE_CHEEK={x:26,y:-1,rx:8,ry:7},FACE_CHEST={x:0,y:135,rx:40,ry:50};
 const MOUTH_DOWN_PX=.9,CHEEK_PX=.8;
 function moveFace(character,ctx,state){
   const video=character.video,pose=video.framePose;
   const weights=video.frameWeights;
   if(!weights)return pose;
   const chest=(state.breath??0)*weights.chest,jaw=(state.jaw??0)*weights.chin;
   // 胸は体なので、顔の傾きでは回さない（上へ持ち上げる＝吸う）。
   if(chest>.01)shiftPatch(character,ctx,pose.x+FACE_CHEST.x*pose.scale,pose.y+FACE_CHEST.y*pose.scale,FACE_CHEST.rx*pose.scale,FACE_CHEST.ry*pose.scale,0,0,-chest*pose.scale);
   if(!(jaw>.005))return pose;
   const angle=pose.angle*Math.PI/180,c=video.frameMatrix[0],s=video.frameMatrix[1];
   const cheek=video.cheekCenter??=faceSpot(pose,FACE_CHEEK.x,FACE_CHEEK.y);
   // faceSpot の座標から元の中心を引く順序を保ち、端数処理を揃える。
   const x=pose.x+c*0,y=pose.y+s*0,mouthDown=MOUTH_DOWN_PX*jaw,cheekDown=CHEEK_PX*jaw;
   shiftPatch(character,ctx,cheek.x,cheek.y,FACE_CHEEK.rx*pose.scale,FACE_CHEEK.ry*pose.scale,angle,(x-s*cheekDown)-pose.x,(y+c*cheekDown)-pose.y);
   const mouth=video.shiftedMouth??={};
   mouth.x=pose.x+((x-s*mouthDown)-pose.x);mouth.y=pose.y+((y+c*mouthDown)-pose.y);
   return mouth;
 }
 // 楕円（中心 center・半径 rx/ry・傾き angle）の中の素の映像を (dx, dy) ずらして重ねる。縁はぼかした楕円（FACE_MASK）で消えていくので、
 // 中心ほどずれ、外側は元のまま。画素の読み出しはせず、作業用の Canvas に描いてから重ねる。
 const FACE_MASK=(()=>{
   let mask=null;
   return ()=>{
     if(mask)return mask;
     mask=Object.assign(document.createElement('canvas'),{width:64,height:64});
     const ctx=mask.getContext('2d'),g=ctx.createRadialGradient(32,32,0,32,32,32);
     g.addColorStop(0,'rgba(0,0,0,1)');g.addColorStop(.35,'rgba(0,0,0,1)');g.addColorStop(.6,'rgba(0,0,0,.75)');g.addColorStop(.8,'rgba(0,0,0,.3)');g.addColorStop(1,'rgba(0,0,0,0)');
     ctx.fillStyle=g;ctx.fillRect(0,0,64,64);
     return mask;
   };
 })();
 function shiftPatch(character,ctx,cx,cy,rx,ry,angle,dx,dy){
   const size=Math.ceil(2*Math.max(rx,ry))+4,x=Math.round(cx-size/2),y=Math.round(cy-size/2);
   const scratch=character.video.scratch??=document.createElement('canvas');
   if(scratch.width<size||scratch.height<size){scratch.width=Math.max(scratch.width,size);scratch.height=Math.max(scratch.height,size);}
   const s=scratch.getContext('2d');
   s.setTransform(1,0,0,1,0,0);s.globalCompositeOperation='copy';
   s.drawImage(character.video.bodyFrame,x-dx,y-dy,size,size,0,0,size,size);
   s.globalCompositeOperation='destination-in';
   s.translate(cx-x,cy-y);s.rotate(angle);s.drawImage(FACE_MASK(),-rx,-ry,2*rx,2*ry);
   s.setTransform(1,0,0,1,0,0);s.globalCompositeOperation='source-over';
   ctx.drawImage(scratch,0,0,size,size,x,y,size,size);
 }
 // 流している動画が予定からこれ以上ずれたら、その位置へ飛ぶ（秒）。それより小さいずれは、速さを最大 VIDEO_CATCH の割合だけ変えて追いつく。
 const VIDEO_SEEK=.5,VIDEO_CATCH=.25,VIDEO_STALL_LOG=20;
 // drift 起因の seek を出してから（終えたらそこから）この秒数（performance.now 基準）は、ずれが 2*VIDEO_SEEK 以下なら飛ばない。
 const VIDEO_SEEK_COOLDOWN=1;
 // 再生器ごとの直近の seek：所要秒（cost）、測りかけの開始時刻（start）、drift 起因か（drift）、drift 起因の seek を出した時刻・終えた時刻（done。終えたら上書き）。
 const seekTimes=new WeakMap();
 // 止まりの記録に添える、ページがしたことの印（markRows）。TRACE_SPAN 秒より古いものは捨てる。
 const marks=[];
 function mark(kind,value){
   const now=performance.now()/1000;
   marks.push({at:now,kind,value});
   while(marks[0].at<now-TRACE_SPAN)marks.shift();
 }
 if(typeof PerformanceObserver==='function'&&PerformanceObserver.supportedEntryTypes?.includes('longtask'))
   new PerformanceObserver(list=>{for(const e of list.getEntries())mark(4,e.duration);}).observe({type:'longtask'});
 function seekSince(element){
   const done=seekTimes.get(element)?.done;
   return done==null?null:performance.now()/1000-done;
 }
 // 映像の乱れの記録（videoEventLog）。リロード後も同じタブで見られるよう sessionStorage に残す。
 // 書き込みは1秒にまとめ、保存できなくても再生は続ける。動画の名前・時刻・コマ数だけで、音声や文章は残さない。
 const VIDEO_EVENT_KEY='aituber.videoEvents';
 let videoEvents=(()=>{try{const saved=JSON.parse(sessionStorage.getItem(VIDEO_EVENT_KEY));return Array.isArray(saved)?saved:[];}catch{return [];}})(),videoEventTimer=null;
 // 出来事を1件ずつ知らせる先（tv-controller.js がサーバーへ送る）。at は発生時刻（UNIXミリ秒）。
 let videoListener=null;
 function noteVideo(event,element){
   const q=element?.getVideoPlaybackQuality?.();
   if(q)Object.assign(event,{dropped:q.droppedVideoFrames,total:q.totalVideoFrames});
   videoListener?.(event.type,event,Date.now());
   videoEvents=videoEventLog(videoEvents,event,+(Date.now()/1000).toFixed(3));
   videoEventTimer??=setTimeout(()=>{videoEventTimer=null;try{sessionStorage.setItem(VIDEO_EVENT_KEY,JSON.stringify(videoEvents));}catch{}},1000);
 }
 // 発話中に流している再生器1本だけ、表示されたコマの時刻（mediaTime）を見張り、currentTime より遅れたら frameLag として残す。
 // 止めている間・シーク中・一時停止中・切り替えでは見張りをやめ、次に流し始めた位置から測り直す（再生は変えない）。
 const framesSeen=new WeakSet();
 function stopFrames(video){
   const watch=video.frameWatch;
   if(!watch)return;
   if(watch.handle!==undefined)watch.element.cancelVideoFrameCallback?.(watch.handle);
   video.frameWatch=null;
 }
 function watchFrames(video,element,clip,state,now){
   const playing=state.plan&&!state.hold&&!element.seeking&&!element.paused;
   // ?probe=rvfc：表示コマの知らせ（rVFC）を見張らない。体の絵と口の位置は従来の非対応端末と同じく currentTime で代える。
   if(!playing||probing('rvfc')||typeof element.requestVideoFrameCallback!=='function'){stopFrames(video);return;}
   let watch=video.frameWatch;
   if(watch?.element!==element){
     stopFrames(video);
     watch=video.frameWatch={element,mediaTime:element.currentTime,at:now,seen:framesSeen.has(element),reported:0};
     watch.onFrame=(at,meta)=>{
       if(video.frameWatch!==watch)return;
       watch.handle=undefined;
       watch.mediaTime=meta.mediaTime;watch.at=at/1000;watch.fresh=true;
       if(!watch.seen){framesSeen.add(element);watch.seen=true;}
     };
   }
   // 描画されない間は再予約しない。描画中は間引かず、次に表示されるコマを追う。
   if(watch.handle===undefined)watch.handle=element.requestVideoFrameCallback(watch.onFrame);
   const result=frameLag(watch,{now,current:element.currentTime});
   watch.reported=result.reported;
   if(result.lag)noteVideo({type:'frameLag',clip:clip.file,seconds:+result.lag.toFixed(3),stalled:result.stalled,planned:+state.time.toFixed(3),current:+element.currentTime.toFixed(3),mediaTime:+watch.mediaTime.toFixed(3)},element);
 }
 // 待機への戻りで、流している再生器がまだ予定の位置まで着いていないか（予定の終わりの後も少し待つため）。
 function catchingUp(character){
   const video=character?.video,planned=video?.planned;
   return !!(planned?.homing&&video.active&&planned.time-video.active.currentTime>.02);
 }
 // 描画の間が空いたとき（tv-controller.js が見つける）。映っている動画の名前とコマ数を添える。
 function noteGap(character,seconds){
   const video=character?.video;
   noteVideo({type:'gap',clip:video?.planned?.file??null,seconds:+seconds.toFixed(3)},video?.active);
 }
 function render(character,state){
   return character.video?renderVideo(character,state):renderStill(character,state);
 }
 function renderStill(character,state,pose=state.pose,eyes=state.eyes){
   const mix=state.mix??1,previous=state.previous??pose;
   const scale=state.scale??1,angle=state.angle??0;
   const mouthMix=state.mouthMix??1;
   // 姿勢画像のキャッシュが微小な開き幅の差で増え続けないよう段階化する。
   const opening=Math.round((state.opening??1)*16)/16;
   const key=opening+'|'+(pose??'')+'|'+(previous??'')+'|'+mix.toFixed(3)+'|'+(state.mouth??'')+'|'+
     (state.previousMouth??'')+'|'+mouthMix.toFixed(3)+'|'+(eyes??'')+'|'+(state.previousEyes??'')+'|'+scale+'|'+angle;
   if(key===character.lastKey)return character.canvas;
   const {canvas,view}=character,ctx=canvas.getContext('2d'),{width,height}=character.manifest.size;
   ctx.setTransform(1,0,0,1,-view.x,-view.y);
   ctx.clearRect(view.x,view.y,view.width,view.height);
   // 呼吸と揺れ：下端の中央を中心に拡大し、傾ける。傾けて端にできる隙間は、先に動かさずに描いた背景で埋める
   // （背景の壁は無地なので人物だけが動いて見える）。
   if(scale!==1||angle!==0){
     ctx.drawImage(character.background,0,0,width,height);
     ctx.translate(width/2,height);ctx.rotate(angle*Math.PI/180);ctx.scale(scale,scale);ctx.translate(-width/2,-height);
   }
   ctx.drawImage(character.background,0,0,width,height);
   let current=poseLayer(character,pose,state.mouth,eyes,opening);
   // 口の形の切り替わり（姿勢の重ね合わせ中は省く）
   if(mouthMix<1&&!(mix<1&&previous!==pose))
     current=mixed(character.mouthCanvas??=blank(character),poseLayer(character,pose,state.previousMouth,eyes,opening),current,mouthMix);
   ctx.drawImage(mix<1&&previous!==pose
     ?mixed(character.mixCanvas??=blank(character),poseLayer(character,previous,state.mouth,state.previousEyes??eyes,opening),current,mix)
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
 function warm(character,video,speech){
   if(character.video){
     for(const img of Object.values(character.video.mouths))snapshot(img);
     snapshot(render(character,frameState({character,speech:null},-Infinity,0)));
     // 待機の絵に切り替えたので、前の発話で映っていた動画も、これから使う位置へ合わせられる。
     if(speech?.plan){
       preseek(character.video,speech.plan,-Infinity,VIDEO_LOAD_AHEAD);
       character.video.loadTo=VIDEO_LOAD_AHEAD;
     }
     return;
   }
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
 window.AITuberAvatarPlayer={load,speech,frameState,render,blend,warm,noteGap,catchingUp,VIDEO_LOAD_AHEAD,videoEvents:()=>videoEvents,listen:fn=>{videoListener=fn;}};
})();
