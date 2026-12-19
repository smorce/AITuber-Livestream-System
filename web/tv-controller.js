'use strict';
// 既存エディターの描画・位置設定を利用し、再生だけを一元管理する。
(function(){
 const {PlaybackState,chooseIdle,schedulerStalled}=AITuberPlayback;
 const {renderGap,videoDiag,planClips}=AITuberAvatarCore;
 const names=['待機A：髪に触れて微笑むロゼ.mp4','待機B：考えながら襟元を整えるロゼ.mp4','待機C：作業中のロゼ.mp4'];
 const clips=[idleVideo];
 const failed=new Set();
 const preview=new URLSearchParams(location.search).get('preview')==='1';
 const autoplay=new URLSearchParams(location.search).get('autoplay')==='1';
 // 止まりの切り分けスイッチ（テレビのページが URL の ?probe= で入れる）。指定がなければ false で、従来と同じ挙動になる。
 const probeTick=!!globalThis.AITuberProbe?.has?.('tick');
 let uiTick=0;
 let autoClaimed=false;
 let claimDenied=false;
 let previous=0,custom=false,socket=null,owner=false,generation=0,loading=null;
 let cfg={flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3};
 let machine=new PlaybackState(cfg),context=null,source=null,buffer=null;
 let startedAt=0,overlapAt=0,lastTick=performance.now(),lastAudioTick=0,hitches=0,pingsSincePong=0,lastReady=null,guardTimer=null,internalSeekUntil=0;
 const seen=new Set();
 let generated=false,generatedStarted=false,activeEvent=null;
 // 静止画アバター：avatarSpeechは準備済み・再生中の発話、avatarCharacterは表示中のキャラクター。
 // avatarFadeは待機動画との切り替え中の重ね合わせ（directionはin/out、videoは重ねる待機動画）。
 let avatarSpeech=null,avatarCharacter=null,avatarVisible=false,avatarFade=null;
 const AVATAR_RENDER_DELAY=.05;
 let fixedSpeech=speechVideo.src;
 function restoreSpeech(){if(!generated)return;generated=false;generatedStarted=false;speechVideo.pause();speechVideo.muted=true;speechVideo.src=fixedSpeech;speechVideo.load();}
 function loadSpeech(url){return new Promise((resolve,reject)=>{let timer;const clean=()=>{clearTimeout(timer);speechVideo.removeEventListener('loadeddata',ok);speechVideo.removeEventListener('error',bad);};const ok=()=>{clean();resolve();};const bad=()=>{clean();reject(new Error('Generated video download or decode failed'));};speechVideo.addEventListener('loadeddata',ok);speechVideo.addEventListener('error',bad);timer=setTimeout(bad,15000);speechVideo.src=url;speechVideo.load();});}
 for(let i=1;i<3;i++){
   const clip=document.createElement('video');
   clip.style.display='none';clip.preload='auto';clip.playsInline=true;clip.muted=true;
   idleVideo.parentElement.appendChild(clip);clip.src=names[i];clip.load();
   clips.push(clip);videos.push(clip);
   clip.addEventListener('ended',()=>onClipEnded(clip));
 }
 clips.forEach((clip,i)=>clip.addEventListener('error',()=>{failed.add(i);if(video===clip)fail('Idle video failed');}));
 syncVideoSettings();
 // tick（25ms）ごとに同じ文言を書き直さない（DOM の書き換えはレイアウトのやり直しを招く）。
 function status(text){const el=$('status');if(el.textContent!==text)el.textContent=text;}
 function send(event){if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify(event));}
 function setFlag(value){speechFlag=value;machine.flag=value;const box=$('speechFlag');if(box.checked!==value)box.checked=value;updateSpeechUI();}
 function audioContext(){context??=new AudioContext();return context;}
 // 再生開始より前の間隔（準備中の重い処理など）を停止判定に数えないよう、計測を開始時点から始める。
 function startMachine(){machine.start();lastTick=performance.now();lastAudioTick=context?.currentTime??0;hitches=0;}
 function remaining(clip){return Number.isFinite(clip.duration)?Math.max(0,(clip.duration-clip.currentTime)/clip.playbackRate):Infinity;}
 function stopSource(){if(source){source.onended=null;try{source.stop();}catch{}source.disconnect();source=null;}clearTimeout(guardTimer);guardTimer=null;buffer=null;}
 function cancel(reason='cancelled',notify=true,message){
   const id=machine.id||loading?.id;
   endDiag(reason==='failed'?'failed':'cancelled');
   loading=null;activeEvent=null;if(generated){speechVideo.pause();speechVideo.muted=true;}stopSource();machine.cancel();setFlag(false);overlapAt=0;
   if(pendingTransition){pendingTransition.to.pause();pendingTransition=null;}
   if(id&&notify)send({type:reason,id,generation,message});
   if(video!==speechVideo)restoreSpeech();
   avatarSpeech=null;
   if(avatarVisible)leaveAvatar();
 }
 // 待機動画へ戻す。次の待機動画の最初のフレームが出るまでは、通常姿勢・閉じた口のアバターを表示し続ける。
 function leaveAvatar(){
   avatarSpeech=null;
   if(!pendingTransition&&!pickIdle(true)){avatarVisible=false;avatarFade=null;}
 }
 function avatarPosition(){
   const ts=context.getOutputTimestamp?.();
   const now=ts&&ts.contextTime>0?ts.contextTime+(performance.now()-ts.performanceTime)/1000:context.currentTime;
   return now-avatarSpeech.audioStart;
 }
 // 映像の乱れの記録をサーバーへ送る（再生権を持つTVだけ）。diagRun は発話ごとの匿名ID（時刻と乱数）。
 let diagRun=null;
 function diag(kind,fields,now=Date.now()){if(owner&&diagRun)send(videoDiag(kind,diagRun,fields,now));}
 function endDiag(reason){if(diagRun){diag('end',{reason});diagRun=null;}}
 AITuberAvatarPlayer.listen(diag);
 // 同じ発話の中で描画の間が空いたら記録する（発話の間・表示していない間は数えない）。
 let renderTrack=null;
 function avatarFrame(){
   if(!avatarVisible||!avatarCharacter){renderTrack=null;return null;}
   const now=performance.now()/1000;
   if(avatarFade?.direction==='out'&&AITuberAvatarCore.avatarOpacity(avatarFade,now)<=0){avatarFade=null;avatarVisible=false;return null;}
   const playing=avatarSpeech?.audioStart!=null&&machine.phase==='playing';
   const position=playing?avatarPosition():-Infinity;
   renderTrack=playing?renderGap(renderTrack,{now,speech:avatarSpeech}):null;
   if(renderTrack?.gap)AITuberAvatarPlayer.noteGap(avatarCharacter,renderTrack.gap);
   const state=AITuberAvatarPlayer.frameState({character:avatarCharacter,speech:playing?avatarSpeech:null},position,now);
   const opacity=AITuberAvatarCore.avatarOpacity(avatarFade,now);
   if(avatarFade?.direction==='in'&&opacity>=1)avatarFade=null;
   lastAvatarState={position,opacity,...state};
   const canvas=AITuberAvatarPlayer.render(avatarCharacter,state);
   return opacity<1&&avatarFade.video.readyState>=2?AITuberAvatarPlayer.blend(avatarCharacter,avatarFade.video,opacity):canvas;
 }
 let lastAvatarState=null;
 function fail(message){cancel('failed',true,message);if(video!==speechVideo&&video.ended&&!pendingTransition)pickIdle();status('Error: '+message);}
 // 映像の切り替え中・終端直後を除いた再生条件。これが崩れたら待っても回復しない。
 function stableReady(){return owner&&context?.state==='running'&&!document.hidden&&!debugOn&&isVideo&&!custom&&(machine.id||loading||(!speechFlag&&video!==speechVideo));}
 function ready(){return stableReady()&&!pendingTransition&&!video.paused;}
 // TV側の都合で再生できない失敗。素材の不足ではないため、固定Dへの切り替えはしない。
 class NotReadyError extends Error{}
 // 発話音声そのものの取得・デコード失敗。固定Dでも同じ音声を使うため、切り替えずに失敗にする。
 class AudioError extends Error{}
 function noFallback(error){return error instanceof NotReadyError||error instanceof AudioError;}
 const READY_WAIT_MS=2000;
 function notReadyReason(){
   if(!owner)return 'not the audio owner';
   if(context?.state!=='running')return 'audio context is '+(context?.state??'missing');
   if(document.hidden)return 'tab is hidden';
   if(debugOn)return 'alignment mode is on';
   if(!isVideo||custom)return 'manual media is selected';
   if(pendingTransition)return 'video transition did not finish';
   if(video.ended)return 'video ended and idle playback did not resume';
   if(video.paused)return 'video is paused';
   return 'unknown state';
 }
 // 待機動画が終端で止まったままなら次の待機動画へ進める（手動素材・位置合わせ・ループOFFは尊重する）。
 // ネイティブの ended 処理と二重に再生しないよう、呼び出しは終端を見てから少し後にする。
 function resumeIdle(){if(!custom&&!debugOn&&isVideo&&$('loop').checked&&video!==speechVideo&&video.ended&&!pendingTransition)pickIdle();}
 // 待機動画の切り替え中・終端直後は一時的に ready() が偽になるため、確定前に一定時間だけ待つ。
 // 取り消し・世代の変化ではfalseを返す。一時停止・非表示などの回復しない状態ではすぐ失敗にする。
 async function waitReady(event){
   const until=performance.now()+READY_WAIT_MS;
   let endedBefore=false;
   for(;;){
     if(loading!==event||generation!==event.generation)return false;
     if(ready())return true;
     // 終端のまま次の確認まで残った場合だけ待機動画を進める（ネイティブの ended 処理と二重に再生しない）。
     const ended=stableReady()&&!pendingTransition&&video.ended;
     if(ended&&endedBefore){resumeIdle();if(ready())return true;}
     // 初めて終端を見た回は ended の処理を待つ。2回続けて終端のまま（ループOFFなど）なら回復しない。
     const settling=stableReady()&&(pendingTransition||(ended&&!endedBefore));
     endedBefore=ended;
     if(!settling||performance.now()>=until)throw new NotReadyError('TV is not ready for playback: '+notReadyReason());
     await new Promise(resolve=>setTimeout(resolve,25));
   }
 }
 function updateReady(){
   const value=!!ready();if(value!==lastReady){lastReady=value;send({type:'ready',ready:value});}
   if(socket?.readyState!==WebSocket.OPEN)return;
   if(autoplay&&!preview&&!autoClaimed&&context?.state==='running'){
     autoClaimed=true;send({type:'claim'});
   }
   if(!owner)status(preview?'プレビュー：音声再生なし':claimDenied?'プレビュー：別のTVが発話中です':'プレビュー：別のTVが音声の再生先です');
   else if(context?.state!=='running')status('音声の自動再生がブラウザで制限されています：open-tv.ps1で起動');
 }
 function pickIdle(fromSpeech=false){
   const available=clips.map((_,i)=>i).filter(i=>!failed.has(i)&&clips[i].readyState>=2);
   const next=chooseIdle(available,fromSpeech?null:previous);
   if(next===null){status('Error: No playable idle videos');return false;}
   previous=next;idleVideo=clips[next];switchVideo(idleVideo);return true;
 }
 function finish(){
   const id=machine.id;activeEvent=null;stopSource();machine.cancel();setFlag(false);overlapAt=0;
   lastReady=false;send({type:'ready',ready:false});
   if(id)send({type:'ended',id,generation});
 }
 async function receive(event){
   if(event.type==='hello'){
     owner=event.owner;generation=event.generation;cfg=event;machine.config=cfg;
     lastReady=null;pingsSincePong++;send({type:'ping'});updateReady();
     if(!owner)status('プレビュー：音声再生なし');
   }
   if(event.type==='pong')pingsSincePong=0;
   if(event.type==='role'){if(owner&&!event.owner)cancel('cancelled',false);owner=event.owner;claimDenied=false;lastReady=null;updateReady();if(owner)status('● 音声再生先：このTV');}
   if(event.type==='claim_denied'){claimDenied=true;updateReady();}
   if(event.type==='clear'){cancel('cancelled',false);generation=event.generation;setTimeout(resumeIdle,50);}
   if(event.type!=='utterance'||!owner||event.generation!==generation||seen.has(event.id))return;
   seen.add(event.id);if(seen.size>1000)seen.delete(seen.values().next().value);
   if(machine.id||loading){send({type:'failed',id:event.id,generation,message:'TV is still playing another speech'});return;}
   loading=event;activeEvent=event;for(const clip of videos)clip.muted=true;
   // 音声は1回だけ取得し、アバター・リップシンクから固定Dへ切り替えるときも使い回す。音声の失敗は固定Dへ切り替えない。
   let audio=null;const getAudio=()=>audio??=decodeAudio(event.url).catch(error=>{throw new AudioError(error.message);});
   try{
     if(event.mode==='avatar'){
       try{await prepareAvatar(event,getAudio());return;}
       catch(error){if(loading!==event||generation!==event.generation)return;avatarSpeech=null;if(noFallback(error))throw error;send({type:'fallback',id:event.id,generation,message:error.message});}
     }
     if(event.mode==='lipsync'){
       try{
         generated=true;generatedStarted=false;
         await loadSpeech(event.video_url);
         if(loading!==event||generation!==event.generation)return;
         if(!await waitReady(event))return;
         generated=true;generatedStarted=false;speechReady=true;speechVideo.muted=true;speechVideo.preservesPitch=true;
         machine.prepare(event.id,speechVideo.duration);loading=null;status('● 動画準備完了：動画終端を待機');return;
       }catch(error){if(loading!==event||generation!==event.generation)return;generated=true;restoreSpeech();if(noFallback(error))throw error;send({type:'fallback',id:event.id,generation,message:error.message});}
     }
     await prepareFixed(event,getAudio());
   }catch(err){if(loading===event){loading=null;activeEvent=null;send({type:'failed',id:event.id,generation,message:err.message});status('Error: '+err.message);setTimeout(resumeIdle,50);}}
 }
 async function decodeAudio(url){
   const response=await fetch(url,{cache:'no-store'});
   if(!response.ok)throw new Error('Audio download failed');
   return audioContext().decodeAudioData(await response.arrayBuffer());
 }
 async function prepareAvatar(event,audio){
   const [character,decoded]=await Promise.all([AITuberAvatarPlayer.load(event.manifest),audio]);
   if(!await waitReady(event))return;
   avatarCharacter=character;avatarSpeech=AITuberAvatarPlayer.speech(character,event.gestures||[],decoded,Number(cfg.mouth_lead)||0,event.moras);
   AITuberAvatarPlayer.warm(character,video,avatarSpeech);
   buffer=decoded;machine.prepare(event.id,decoded.duration);loading=null;
   status('● 音声準備完了：待機動画の終端を待機');
 }
 // 待機動画の終端で表示を切り替え、描画準備時間と、身ぶりの先行不足分・口の先行分の長い方だけ後ろに音声を予約する。
 function startAvatar(){
   const id=machine.id;
   source=context.createBufferSource();source.buffer=buffer;source.connect(context.destination);
   avatarSpeech.audioStart=context.currentTime+AVATAR_RENDER_DELAY+AITuberAvatarCore.audioDelay(avatarSpeech);
   source.start(avatarSpeech.audioStart);
   diagRun=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8);
   diag('start',{clips:planClips(avatarCharacter.video?.graph,avatarSpeech.plan)});
   startMachine();setFlag(true);avatarVisible=true;avatarFade={direction:'in',start:performance.now()/1000,video};
   for(const clip of videos)clip.muted=true;
   send({type:'started',id,generation});
 }
 async function prepareFixed(event,audio=decodeAudio(event.url)){
   const decoded=await audio;
   if(!await waitReady(event))return;
   if(speechVideo.readyState<2)await loadSpeech(fixedSpeech);
   // 固定Dの読み込み中に待機動画が切り替わることがあるため、確定の直前にもう一度待つ。
   if(!await waitReady(event))return;
   speechReady=true;buffer=decoded;machine.prepare(event.id,decoded.duration);loading=null;
   status('● 音声準備完了：動画終端を待機');
 }
 async function videoError(clip){
   if(clip===speechVideo&&loading)return;
   if(clip===speechVideo&&generated&&!generatedStarted&&activeEvent){
     const event=activeEvent;cancel('cancelled',false);loading=event;activeEvent=event;
     send({type:'fallback',id:event.id,generation,message:'Generated video decode failed before playback'});
     try{await prepareFixed(event);}catch(error){if(loading===event)fail(error.message);}
     return;
   }
   if(clip===speechVideo||clip===video)fail('Video decode failed');
 }

 function overlapDeadline(){return overlapAt+cfg.max_idle_overlap*1000;}
 function transitionTimeLeft(now){
   // 発話動画の初回通知を待つ保留中だけ、描画のフォールバックまで待てるようにする。
   const frameDeadline=pendingTransition?.to===speechVideo?pendingTransition.firstFrameDeadline??0:0;
   return Math.max(overlapDeadline(),frameDeadline)-now;
 }
 function guardTransition(id,message){
   function check(){
     if(machine.id!==id||video===speechVideo)return;
     const left=transitionTimeLeft(performance.now());
     if(left<=0){fail(message);return;}
     const t=pendingTransition;
     if(t?.to===speechVideo&&t.firstFrameDeadline>overlapDeadline()){
       // 猶予まで延期済みなら、初回通知で元の期限を使ってタイマーを予約し直す。
       t.recheckDeadline=()=>{
         clearTimeout(guardTimer);
         guardTimer=setTimeout(check,Math.max(0,transitionTimeLeft(performance.now())));
       };
     }
     guardTimer=setTimeout(check,left);
   }
   guardTimer=setTimeout(check,Math.max(0,overlapDeadline()-performance.now()));
 }
 function startAudio(){
   if(!buffer||(!ready()&&!video.ended)){fail('Playback readiness lost');return;}
   const id=machine.id;
   source=audioContext().createBufferSource();source.buffer=buffer;source.connect(context.destination);
   startedAt=context.currentTime;overlapAt=performance.now();startMachine();setFlag(true);
   source.onended=()=>{if(machine.id===id){machine.audioEnded(id);setFlag(false);send({type:'audio_ended',id,generation});if(video===speechVideo)clearTimeout(guardTimer);}};
   source.start();send({type:'started',id,generation});
   for(const clip of videos)clip.muted=true;
   guardTransition(id,'Speech video transition timeout');
 }
 function tick(){
   const now=performance.now(),audioNow=context?.currentTime??0;
   // アバターは音声時計が進んでいれば短い引っかかりを許し、次の描画でavatarPositionから位置を合わせ直す。
   if(machine.id&&machine.phase==='playing'){
     const gap=now-lastTick;
     if(schedulerStalled(gap,(audioNow-lastAudioTick)*1000,{avatar:!!avatarSpeech}))fail('Playback scheduler stalled');
     else if(gap>300)hitches++;
   }
   lastTick=now;lastAudioTick=audioNow;
   // 応答が止まったかは「送った ping に pong が返らないまま何回たまったか」で見る。
   // 壁時計との差だけで見ると、素材の読み込みなどでメインスレッドが数秒止まっただけでも
   // タイムアウト扱いになる（実マイク確認で初回の文節がこれで失敗した）。
   if(owner&&pingsSincePong>=6&&(machine.id||loading))fail('Playback connection timed out');
   if(generated&&video!==speechVideo&&!machine.id&&!loading&&!pendingTransition)restoreSpeech();
   // 次の待機動画が動き出したら、アバターを薄くしながら動画へ戻す（消すのはavatarFrame）。
   if(avatarVisible&&!avatarSpeech&&!pendingTransition&&!video.paused&&avatarFade?.direction!=='out')avatarFade={direction:'out',start:performance.now()/1000,video};
   if(avatarFade?.direction==='out'&&AITuberAvatarCore.avatarOpacity(avatarFade,performance.now()/1000)<=0){avatarFade=null;avatarVisible=false;}
   // ?probe=tick：25ミリ秒ごとの処理のうち、表示だけのもの（状態の文と ready の通知）を200ミリ秒に間引く。
   // 再生の判断（待機の終端・発話の開始/終了）は従来どおり25ミリ秒ごとに見る。
   if(!probeTick||(++uiTick&7)===0)updateReady();
   if(!machine.id)return;
   if(overlapAt&&video!==speechVideo&&transitionTimeLeft(now)<0){fail('Speech video transition timeout');return;}
   if(debugOn||document.hidden||!isVideo||context?.state!=='running'){fail('Playback interrupted');return;}
   if(machine.phase==='prepared'&&video!==speechVideo&&!pendingTransition&&!video.paused){
     const left=remaining(video);
     if(left<=cfg.flag_lead)setFlag(true);
     if(!generated&&!avatarSpeech&&left<=machine.lead)startAudio();
   }
   if(machine.phase==='playing'&&avatarSpeech){
     // キーフレーム動画では、話し終わっても待機へ戻る動きが残っていれば end まで待つ。
     if(avatarPosition()>=(avatarSpeech.end??avatarSpeech.duration)){
       // 待機へ戻る絵が遅れていれば、最大 HOME_GRACE 秒だけ追いつくのを待つ（着いたらすぐ終える）。
       avatarSpeech.overAt??=performance.now();
       if(performance.now()-avatarSpeech.overAt<AITuberAvatarCore.HOME_GRACE*1000&&AITuberAvatarPlayer.catchingUp(avatarCharacter))return;
       const id=machine.id;machine.audioEnded(id);send({type:'audio_ended',id,generation});endDiag('ended');finish();leaveAvatar();
     }
     return;
   }
   if(machine.phase==='playing'&&generated){
     if(video===speechVideo&&speechVideo.ended&&!pendingTransition){window.AITuberTV.onClipEnded(speechVideo);return;}
     if(speechVideo.muted)speechVideo.muted=false;
     if(remaining(speechVideo)<=cfg.off_lead)setFlag(false);
     if((video!==speechVideo&&transitionTimeLeft(now)<0)||(speechVideo.paused&&!speechVideo.ended&&!pendingTransition)){fail('Generated video playback interrupted');}
     return;
   }
   if(machine.phase==='playing'){
     if(video!==speechVideo){if(transitionTimeLeft(now)<0)fail('Speech video transition timeout');}
     else{
       clearTimeout(guardTimer);guardTimer=null;
       const left=Math.max(0,machine.duration-(context.currentTime-startedAt));
       if(machine.shouldOff(left,remaining(video)))setFlag(false);
       if(video.paused&&!video.ended&&!pendingTransition)fail('Speech video paused');
     }
   }
 }
 window.AITuberTV={
   beforeSwitch(){internalSeekUntil=performance.now()+500;},
   tick,
   syncAudio(){if(machine.id||loading)for(const clip of videos)clip.muted=!(generated&&generatedStarted&&machine.id&&clip===speechVideo);},
   onClipEnded(which){
     if(debugOn||!isVideo||video!==which||pendingTransition)return false;
     if(which===speechVideo){
       if(generated&&machine.id){const id=machine.id;machine.audioEnded(id);setFlag(false);send({type:'audio_ended',id,generation});finish();pickIdle(true);return true;}
       if(generated){if(speechFlag)switchVideo(speechVideo);else pickIdle(true);return true;}
       if(machine.id){
         if(!machine.canIdle()){switchVideo(speechVideo);return true;}
         finish();pickIdle(true);return true;
       }
       if(!speechFlag&&!custom){pickIdle(true);return true;}
       return false;
     }
     if(!clips.includes(which)||custom)return false;
     if(machine.id&&machine.phase==='prepared'&&avatarSpeech){startAvatar();return true;}
     if(machine.id&&machine.phase==='prepared'&&generated){
       startMachine();setFlag(true);generatedStarted=true;overlapAt=performance.now();speechVideo.muted=false;
       switchVideo(speechVideo);
       send({type:'started',id:machine.id,generation});
       guardTransition(machine.id,'Generated video transition timeout');
       return true;
     }
     if(machine.id&&machine.phase==='prepared'){startAudio();}
     if(machine.id&&!machine.canIdle()){switchVideo(speechVideo);return true;}
     if(speechFlag&&speechReady&&!loading){switchVideo(speechVideo);return true;}
     if($('loop').checked)pickIdle();
     return true;
   },
   cancel,
   avatarFrame,
   snapshot(){return {phase:machine.phase,id:machine.id,mode:avatarSpeech?'avatar':generated?'lipsync':'fixed',owner,generation,flag:speechFlag,clip:avatarVisible?'avatar':video===speechVideo?'D':names[clips.indexOf(video)],device:context?.state,hitches,avatar:avatarVisible?lastAvatarState:null,stalls:avatarCharacter?.video?.stalls??[],events:AITuberAvatarPlayer.videoEvents()};}
 };
 function connect(){
   autoClaimed=false;
   socket=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}/ws?preview=${new URLSearchParams(location.search).get('preview')==='1'?'1':'0'}`);
   socket.onmessage=e=>{receive(JSON.parse(e.data)).catch(err=>fail(err.message));};
   socket.onclose=()=>{owner=false;lastReady=null;pingsSincePong=0;cancel('failed',false);status('Error: TV connection lost');setTimeout(connect,1500);};
 }
 // 既存操作の前に音声を停止し、エディターの操作結果を尊重する。
 const cancelIds=new Set(['pause','reset','debugFlag','debugIdle','debugSpeech','debugBlink','loadBtn']);
 document.addEventListener('click',e=>{
   const id=e.target.closest('[id]')?.id;
   if(cancelIds.has(id))cancel();
 },true);
 document.addEventListener('change',e=>{
   if(e.target.id==='speechFlag'){
     setFlag(e.target.checked);
     updateReady();
   }
   if(['mediaFile','speechFile','settingsFile'].includes(e.target.id)){cancel();if(e.target.id==='mediaFile')custom=true;if(e.target.id==='speechFile')queueMicrotask(()=>{fixedSpeech=speechVideo.src;});}
 },true);
 document.addEventListener('visibilitychange',()=>{if(document.hidden){cancel('failed',true,'TV tab was hidden');send({type:'ready',ready:false});lastReady=false;}});
 window.addEventListener('pagehide',()=>{cancel('failed',true,'TV page closed');socket?.close();});
 for(const clip of videos){
   clip.muted=true;
   clip.addEventListener('error',()=>{videoError(clip).catch(error=>fail(error.message));});
   clip.addEventListener('seeking',()=>{if(machine.id&&clip===video&&!pendingTransition&&!clip.ended&&performance.now()>internalSeekUntil)cancel();});
 }
 $('mute').addEventListener('change',()=>{if(machine.id)for(const clip of videos)clip.muted=!(generated&&generatedStarted&&clip===speechVideo);});
 setInterval(tick,25);
 setInterval(()=>{if(socket?.readyState===1){pingsSincePong++;send({type:'ping'});}},500);
 if(location.protocol==='http:'||location.protocol==='https:'){
   audioContext().resume().catch(()=>{});connect();
 }
})();
