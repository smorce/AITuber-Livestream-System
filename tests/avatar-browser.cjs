const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const base=process.env.AITUBER_TEST_URL||'http://127.0.0.1:17863';

// [秒, dB(nullは無音)] の正弦波を16bitモノラルWAVにする。
function wav(parts,rate=48000){
 const samples=[];
 for(const [seconds,db] of parts){const a=db===null?0:10**(db/20)*Math.SQRT2;for(let i=0;i<Math.round(seconds*rate);i++)samples.push(a*Math.sin(2*Math.PI*220*i/rate));}
 const buf=Buffer.alloc(44+samples.length*2);
 buf.write('RIFF',0);buf.writeUInt32LE(36+samples.length*2,4);buf.write('WAVEfmt ',8);buf.writeUInt32LE(16,16);buf.writeUInt16LE(1,20);buf.writeUInt16LE(1,22);
 buf.writeUInt32LE(rate,24);buf.writeUInt32LE(rate*2,28);buf.writeUInt16LE(2,32);buf.writeUInt16LE(16,34);buf.write('data',36);buf.writeUInt32LE(samples.length*2,40);
 samples.forEach((s,i)=>buf.writeInt16LE(Math.max(-32768,Math.min(32767,Math.round(s*32767))),44+i*2));
 return buf;
}

test('静止画アバター：身ぶりが音声より先に出て、口が音量で動き、終端で待機へ戻る',{timeout:120000},async()=>{
 const audio=wav([[.5,-15],[.5,null],[.5,-30],[.5,-15]]);
 const gestures=[{gesture:'deny',anchor:0},{gesture:'palm_up',anchor:1.0}];
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--autoplay-policy=no-user-gesture-required']});
 try{
  for(const scenario of ['normal','clear','missing-asset']){
   const page=await browser.newPage();const messages=[],errors=[];let peer,audioRequests=0;
   page.on('pageerror',error=>errors.push(error.message));
   await page.route('**/api/audio/*',route=>{audioRequests++;return route.fulfill({contentType:'audio/wav',body:audio});});
   // 静止画で話す場合を確かめるので、本物の manifest からキーフレーム動画（videos）だけ外して渡す。
   await page.route('**/avatar/rose/manifest.json',async route=>{const response=await route.fetch();const manifest=await response.json();delete manifest.videos;await route.fulfill({response,json:manifest});});
   if(scenario==='missing-asset')await page.route('**/avatar/rose/mouth_open.png',route=>route.fulfill({status:404,body:''}));
   await page.routeWebSocket('**/ws?*',ws=>{
    peer=ws;ws.onMessage(raw=>{const event=JSON.parse(raw);messages.push(event);if(event.type==='ping')ws.send(JSON.stringify({type:'pong'}));});
    ws.send(JSON.stringify({type:'hello',owner:true,generation:0,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3}));
   });
   await page.goto(base+'/'+encodeURIComponent('ブラウン管TV_配信プラットフォーム.html'));
   await page.waitForFunction(()=>window.AITuberTV?.snapshot().device==='running'&&videos.every(v=>v.readyState>=2));
   await page.evaluate(()=>{video.currentTime=video.duration-2;});
   await page.waitForFunction(()=>!video.seeking);
   peer.send(JSON.stringify({type:'utterance',id:'test',generation:0,mode:'avatar',url:'/api/audio/test',manifest:'/avatar/rose/manifest.json',gestures}));
   if(scenario==='missing-asset'){
    await page.waitForFunction(()=>AITuberTV.snapshot().phase==='prepared'&&AITuberTV.snapshot().mode==='fixed',{},{timeout:10000});
    const fallback=messages.find(e=>e.type==='fallback');
    assert.match(fallback.message,/口 open/);
    assert.equal(audioRequests,1);
    peer.send(JSON.stringify({type:'clear',generation:1}));
    await page.close();continue;
   }
   await page.waitForFunction(()=>AITuberTV.snapshot().phase==='prepared'&&AITuberTV.snapshot().mode==='avatar',{},{timeout:10000});
   await page.evaluate(()=>{window.avatarLog=[];const id=setInterval(()=>{const s=AITuberTV.snapshot();if(s.avatar)avatarLog.push({...s.avatar,phase:s.phase});},5);window.stopAvatarLog=()=>clearInterval(id);});
   await page.waitForFunction(()=>AITuberTV.snapshot().clip==='avatar',{},{timeout:10000});
   if(scenario==='clear'){
    await page.waitForFunction(()=>AITuberTV.snapshot().avatar?.position>.3);
    peer.send(JSON.stringify({type:'clear',generation:1}));
    await page.waitForFunction(()=>AITuberTV.snapshot().id===null&&AITuberTV.snapshot().clip!=='avatar');
    assert.ok(!messages.some(e=>e.type==='ended'));
    await page.close();continue;
   }
   await page.waitForFunction(()=>AITuberTV.snapshot().id===null,{},{timeout:10000});
   await page.waitForFunction(()=>AITuberTV.snapshot().clip!=='avatar'&&!video.paused,{},{timeout:10000});
   const log=await page.evaluate(()=>{stopAvatarLog();return avatarLog;});
   const playing=log.filter(s=>s.phase==='playing'&&Number.isFinite(s.position));
   // 冒頭の身ぶりは音声の0.2秒前から出ていて、その間の口は閉じたまま
   const before=playing.filter(s=>s.position<0);
   assert.ok(before.length>0,'音声前の描画がない');
   assert.ok(before.filter(s=>s.position<-.205).every(s=>s.pose==='neutral'));
   assert.ok(before.filter(s=>s.position>=-.195).every(s=>s.pose.startsWith('deny')));
   assert.ok(before.some(s=>s.pose==='deny_in'),'冒頭の身ぶりが動き始めのコマから先行していない');
   assert.ok(before.every(s=>s.mouth==='closed'));
   const at=(from,to)=>{const xs=playing.filter(s=>s.position>=from&&s.position<to);assert.ok(xs.length>=5,`${from}〜${to}秒の描画記録が少ない`);return xs;};
   // 声のある間は母音の口、無音は閉じた口
   const vowel=s=>['a','i','u','e','o'].includes(s.mouth);
   assert.ok(at(.05,.45).every(vowel));
   assert.ok(at(.55,.95).every(s=>s.mouth==='closed'));
   assert.ok(at(1.05,1.45).every(vowel));
   assert.ok(at(1.55,1.95).every(vowel));
   // 姿勢は次の切り替えまで続く：否定は最初のまとまりの間（説明の中割の1コマ前に否定の中割へ）、文中の説明は anchor 1.0 の0.2秒前（0.8秒）から話し終わり近くまで
   assert.ok(at(.05,.6).every(s=>s.pose==='deny'));
   assert.ok(at(.65,.8).some(s=>s.pose==='deny_in'),'否定から説明へ、否定の中割を通っていない');
   assert.ok(at(.8,.9).some(s=>s.pose==='palm_up_in'),'説明の動き始めのコマがない');
   assert.ok(at(.95,1.75).every(s=>s.pose==='palm_up'));
   // 待機動画との切り替えは重ねながら移る：入るときは薄い状態から、戻るときは音声の後で薄くなっていく
   const fading=s=>s.opacity>0&&s.opacity<1;
   assert.ok(log.some(s=>s.phase==='playing'&&fading(s)),'入るときのクロスフェードがない');
   assert.ok(log[0].opacity<.5,'最初から濃く表示されている');
   assert.ok(log.some(s=>s.phase!=='playing'&&fading(s)),'戻るときのクロスフェードがない');
   assert.ok(playing.filter(s=>s.position>.3).every(s=>s.opacity===1));
   // 姿勢の切り替えは重ねながら移り、話し終わりは正面へ戻る
   assert.ok(playing.some(s=>s.mix>0&&s.mix<1),'姿勢が重ねずに切り替わった');
   assert.ok(at(1.96,2).every(s=>s.pose==='neutral'));
   assert.ok(log.filter(s=>s.phase!=='playing').every(s=>s.pose==='neutral'));
   assert.ok(messages.some(e=>e.type==='ended'));
   assert.equal(messages.filter(e=>e.type==='started').length,1);
   assert.ok(!messages.some(e=>e.type==='failed'||e.type==='fallback'));
   assert.equal(audioRequests,1);
   assert.deepEqual(errors,[]);
   await page.close();
  }
 }finally{await browser.close();}
});


test('待機動画の切り替え中に音声の準備が終わっても、固定動画へ切り替えず一度だけ再生する',async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--autoplay-policy=no-user-gesture-required']});
 try{
  for(const action of ['play','clear','fixed','timeout']){
   const page=await browser.newPage(),messages=[];
   let peer,downloads=0;
   await page.route('**/api/audio/*',route=>{
     downloads++;
     return route.fulfill({contentType:'audio/wav',body:wav([[1,-15]])});
   });
   await page.routeWebSocket('**/ws?*',ws=>{
     peer=ws;
     ws.onMessage(raw=>{
       const event=JSON.parse(raw);
       if(event.type==='ping')ws.send(JSON.stringify({type:'pong'}));
       if(event.id===action)messages.push(event);
     });
     ws.send(JSON.stringify({type:'hello',owner:true,generation:0,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3}));
   });
   await page.goto(base+'/'+encodeURIComponent('ブラウン管TV_配信プラットフォーム.html'));
   await page.waitForFunction(()=>window.AITuberTV?.snapshot().device==='running'&&videos.every(v=>v.readyState>=2));
   await page.evaluate(async()=>{
     await AITuberAvatarPlayer.load('/avatar/rose/manifest.json');
     // 次の待機動画の表示だけを遅らせ、切り替えと発話の到着が重なる状況を再現する。
     const finish=finishPendingTransition;
     finishPendingTransition=()=>{};
     window.releaseTransition=()=>{finishPendingTransition=finish;};
     const decode=AudioContext.prototype.decodeAudioData;
     AudioContext.prototype.decodeAudioData=async function(data){
       const buffer=await decode.call(this,data);
       window.decoded=true;
       return buffer;
     };
     video.currentTime=video.duration-.25;
   });
   await page.waitForFunction(()=>pendingTransition?.decoded);
   peer.send(JSON.stringify({type:'utterance',id:action,generation:0,mode:action==='fixed'?'fixed':'avatar',url:'/api/audio/test',manifest:'/avatar/rose/manifest.json',gestures:[]}));
   await page.waitForFunction(()=>window.decoded);
   await page.waitForTimeout(200);
   assert.deepEqual(messages,[]);
   if(action==='timeout'){
     // 切り替わらない場合も、同じ音声を再取得したり固定動画で再試行したりしない。
     await page.waitForFunction(()=>document.getElementById('status').textContent.includes('TV is not ready'),null,{timeout:6000});
     assert.deepEqual(messages.map(m=>m.type),['failed']);
     assert.match(messages[0].message,/video transition/i);
     assert.equal(downloads,1);
     await page.close();
     continue;
   }
   if(action==='clear'){
     peer.send(JSON.stringify({type:'clear',generation:1}));
     await page.waitForFunction(()=>AITuberTV.snapshot().generation===1);
   }
   await page.evaluate(()=>{if(pendingTransition)pendingTransition.to.playbackRate=8;releaseTransition();});
   if(action==='play'){
     await page.waitForFunction(()=>AITuberTV.snapshot().mode==='avatar'&&AITuberTV.snapshot().phase==='playing');
     await page.waitForFunction(()=>!AITuberTV.snapshot().id);
     assert.deepEqual(messages.map(m=>m.type),['started','audio_ended','ended']);
   }else if(action==='fixed'){
     await page.waitForFunction(()=>AITuberTV.snapshot().phase==='prepared'&&AITuberTV.snapshot().mode==='fixed');
     peer.send(JSON.stringify({type:'clear',generation:1}));
     await page.waitForFunction(()=>AITuberTV.snapshot().generation===1);
     assert.deepEqual(messages,[]);
   }else{
     await page.waitForFunction(()=>!pendingTransition&&!video.paused&&!video.ended);
     await page.waitForTimeout(150);
     assert.equal((await page.evaluate(()=>AITuberTV.snapshot())).id,null);
     assert.deepEqual(messages,[]);
   }
   assert.equal(downloads,1);
   await page.close();
  }
 }finally{await browser.close();}
});

test('動画アバターの描画が一時的に遅れても音声の位置に追いつき、最後まで一度だけ再生する',async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--autoplay-policy=no-user-gesture-required']});
 try{
   const page=await browser.newPage(),messages=[];
   let peer;
   await page.route('**/api/audio/*',route=>route.fulfill({contentType:'audio/wav',body:wav([[2,-15]])}));
   await page.routeWebSocket('**/ws?*',ws=>{
     peer=ws;
     ws.onMessage(raw=>{
       const event=JSON.parse(raw);
       if(event.type==='ping')ws.send(JSON.stringify({type:'pong'}));
       if(event.id==='hitch')messages.push(event);
     });
     ws.send(JSON.stringify({type:'hello',owner:true,generation:0,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3}));
   });
   await page.goto(base+'/'+encodeURIComponent('ブラウン管TV_配信プラットフォーム.html'));
   await page.waitForFunction(()=>window.AITuberTV?.snapshot().device==='running'&&videos.every(v=>v.readyState>=2));
   await page.evaluate(()=>{video.currentTime=video.duration-2;});
   await page.waitForFunction(()=>!video.seeking);
   peer.send(JSON.stringify({type:'utterance',id:'hitch',generation:0,mode:'avatar',url:'/api/audio/hitch',manifest:'/avatar/rose/manifest.json',gestures:[]}));
   await page.waitForFunction(()=>AITuberTV.snapshot().avatar?.position>.15);
   const position=await page.evaluate(()=>{
     const before=AITuberTV.snapshot().avatar.position;
     // メインスレッドだけを止め、Web Audio が再生を続けられる状況を作る。
     const until=performance.now()+450;
     while(performance.now()<until){}
     return before;
   });
   await page.waitForFunction(t=>!AITuberTV.snapshot().id||AITuberTV.snapshot().avatar?.position>t+.35,position);
   const resumed=await page.evaluate(()=>AITuberTV.snapshot());
   await page.waitForFunction(()=>!AITuberTV.snapshot().id);
   assert.deepEqual(messages.map(m=>m.type),['started','audio_ended','ended'],JSON.stringify(messages));
   assert.equal(resumed.phase,'playing');
   assert.ok(resumed.avatar.position>position+.35);
 }finally{await browser.close();}
});

test('基準音声の強弱が同じ口の絵にも反映され、動画のシーク中も口が動く',async()=>{
 const fs=require('node:fs'),path=require('node:path');
 const file=path.join(__dirname,'../基準音声/好きなものね…え、えっと、そんなこと聞かれても.wav');
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 try{
   const page=await browser.newPage();
   await page.routeWebSocket('**/ws?*',()=>{});
   await page.goto(base+'/'+encodeURIComponent('ブラウン管TV_配信プラットフォーム.html'));
   const result=await page.evaluate(async encoded=>{
     const player=AITuberAvatarPlayer,character=await player.load('/avatar/rose/manifest.json');
     const ctx=new OfflineAudioContext(1,1,48000);
     const buffer=await ctx.decodeAudioData(Uint8Array.from(atob(encoded),c=>c.charCodeAt(0)).buffer);
     const speech=player.speech(character,[],buffer),item={character,speech};
     // 基準音声の約0.7秒と1.6秒は、同じ「う・お」の口で声量が違う。
     const strong=player.frameState(item,17.5/24,0),weak=player.frameState(item,38.5/24,0);
     const video=character.video,clip=video.graph.clips[video.rest],element=clip.elements[0];
     if(element.readyState<2)await new Promise(resolve=>element.addEventListener('loadeddata',resolve,{once:true}));
     const draw=state=>player.render(character,{...state,clip:video.rest,time:0,hold:true});
     const canvas=draw(strong),context=canvas.getContext('2d');
     const {x,y}=AITuberAvatarCore.mouthPoseAt(clip,0);
     const pixels=()=>Array.from(context.getImageData(Math.floor(x)-20,Math.floor(y)-15,40,30).data);
     const first=pixels();
     Object.defineProperty(element,'seeking',{value:true});
     draw(weak);
     const second=pixels();
     draw(strong);
     const third=pixels();
     return {mouths:[strong.mouth,weak.mouth],changed:first.some((v,i)=>v!==second[i]),restored:first.every((v,i)=>v===third[i])};
   },fs.readFileSync(file).toString('base64'));
   assert.ok(result.mouths.every(shape=>shape==='u'||shape==='o'));
   assert.ok(result.changed,'Mouth pixels did not change during seek');
   assert.ok(result.restored,'Mouth overlays accumulated during seek');
 }finally{await browser.close();}
});

async function loadLipRenderer(page){
 const fs=require('node:fs'),path=require('node:path');
 const read=name=>fs.readFileSync(path.join(__dirname,'..',name));
 await page.addScriptTag({content:read('web/avatar-core.js').toString()});
 // 本番の公開APIを変えずに、口の描画部分だけを検査する。
 await page.addScriptTag({content:read('web/avatar-player.js').toString()
   .replace('window.AITuberAvatarPlayer=', 'window.paint=paintVideoLips;window.moveFace=moveFace;window.AITuberAvatarPlayer=')});
 return read;
}

function lipSources(read){
 return Object.fromEntries(['closed','a','i','u','e','o'].map(shape=>
   [shape,read('avatar/rose/videos/口/'+shape+'.png').toString('base64')]));
}

test('動画口の実素材6種とその中間で二本線や口角の切れ端が出ない',async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
   const page=await browser.newPage();
   const read=await loadLipRenderer(page);
   const sources=lipSources(read);
   const failures=await page.evaluate(async sources=>{
     const canvas=document.createElement('canvas');
     canvas.width=75;canvas.height=32;
     const ctx=canvas.getContext('2d',{willReadFrequently:true}),mouths={},bad=[];
     for(const [shape,data] of Object.entries(sources)){
       const img=mouths[shape]=new Image();
       img.src='data:image/png;base64,'+data;
       await img.decode();
     }
     const video={mouths,frameMatrix:[1,0,0,1]};
     for(const mouth in mouths)for(const previousMouth in mouths)
     for(const opening of [.14,.25,.32,.44,.55,.62,.68,.72,.75,.85,1,1.15,1.25,1.37,1.42])
     for(const lipWidth of [.76,1,1.14])for(const mouthMix of [.25,.5,.75,1]){
       ctx.resetTransform();ctx.globalAlpha=1;
       ctx.fillStyle='#fff7ee';ctx.fillRect(0,0,75,32);
       ctx.drawImage(mouths.closed,0,0);
       // お礼の笑顔で、元動画の口角が左右約16画素まで伸びる。
       ctx.fillStyle='#803e40';
       for(const x of [20,52])ctx.fillRect(x,4,3,4);
       window.paint(ctx,video,{x:37,y:15.5},{mouth,previousMouth,opening,lipWidth,mouthMix});
       const pixels=ctx.getImageData(23,0,29,32).data;
       let bands=0,last=false;
       for(let y=0;y<32;y++){
         let ink=false;
         for(let x=0;x<29;x++)if(pixels[(y*29+x)*4+1]<204)ink=true;
         if(ink&&!last)bands++;
         last=ink;
       }
       const wide=ctx.getImageData(17,0,41,32).data;
       // 閉じ口の中央には元々隙間がある。左右それぞれで、口角の外の孤立片を検査する。
       let fragment=false;
       for(const side of [-1,1]){
         let seen=false,gap=0;
         for(let i=0;i<=20;i++){
           let ink=false;
           for(let y=0;y<32;y++)if(wide[4*(y*41+20+i*side)+1]<212)ink=true;
           if(ink){
             if(seen&&gap>=2)fragment=true;
             seen=true;gap=0;
           }else gap++;
         }
       }
       if(bands!==1||fragment)bad.push({mouth,previousMouth,opening,lipWidth,mouthMix,bands,fragment});
     }
     return bad;
   },sources);
   assert.equal(failures.length,0,JSON.stringify(failures.slice(0,3)));
 }finally{await browser.close();}
});

test('大きく口を開けても元動画のあごの輪郭と頬、服の外縁を保つ',async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
   const page=await browser.newPage(),read=await loadLipRenderer(page);
   for(const [name,index] of [['腕組み→待機.mp4',0],['照れ→照れ_話す2.mp4',134],['待機→お礼.mp4',300]]){
     const clip=require('../avatar/rose/videos/videos.json').clips.find(c=>c.file===name);
     const frame=require('node:child_process').execFileSync('ffmpeg',[
       '-v','error','-i',require('node:path').join(__dirname,'../avatar/rose/videos',clip.file),
       '-vf','select=eq(n\\,'+index+')','-frames:v','1','-f','image2pipe','-vcodec','png','-'
     ]);
     const result=await page.evaluate(async({clip,index,images})=>{
       const core=AITuberAvatarCore,pose=core.mouthPoseAt(clip,index/clip.fps);
       const mouths={};
       for(const [key,data] of Object.entries(images)){
         const img=mouths[key]=new Image();
         img.src='data:image/png;base64,'+data;
         await img.decode();
       }
       const bodyFrame=mouths.frame,canvas=document.createElement('canvas');
       canvas.width=bodyFrame.width;canvas.height=bodyFrame.height;
       const ctx=canvas.getContext('2d',{willReadFrequently:true});
       const video={mouths,bodyFrame,framePose:pose,frameMatrix:core.mouthMatrix(pose,0,0),frameWeights:core.faceWeights(clip,index/clip.fps)};
       const x=Math.round(pose.x),y=Math.round(pose.y);
       // 顎先とその左右で、肌から輪郭線に変わる最初の行を比較する。
       function profile(){
         const pixels=ctx.getImageData(x-38,y-18,77,50).data;
         return Array.from({length:77},(_,i)=>{
           const u=Math.abs(i-38);
           for(let j=18+Math.floor(12-.021*u*u);j<50;j++)
             if(pixels[4*(77*j+i)+1]<170)return j-18;
           return -20;
         });
       }
       ctx.drawImage(bodyFrame,0,0);
       // 胸の呼吸で赤い服の外縁が動かないことを、各行の左右端で確認する。
       function jacket(){
         const {width,height}=canvas;
         const pixels=ctx.getImageData(0,0,width,height).data,edges=[];
         for(let row=y+80;row<Math.min(height,y+190);row++){
           let left=width,right=-1;
           for(let col=0;col<width;col++){
             const i=4*(row*width+col);
             if(pixels[i]>70&&pixels[i+1]<70&&pixels[i+2]<80){
               left=Math.min(left,col);right=col;
             }
           }
           edges.push(left,right);
         }
         return edges;
       }
       const source=profile(),profiles=[],edges=jacket();
       window.moveFace({video},ctx,{breath:core.VIDEO_BREATH_PX});
       const inhale=jacket();
       ctx.resetTransform();ctx.drawImage(bodyFrame,0,0);
       window.moveFace({video},ctx,{jaw:1});
       profiles.push(profile());
       for(const [jaw,opening] of [[0,1],[.5,1],[1,1],[1,1.42]]){
         ctx.resetTransform();ctx.drawImage(bodyFrame,0,0);
         const center=window.moveFace({video},ctx,{jaw});
         window.paint(ctx,video,center,{mouth:opening>1?'i':'a',opening,lipWidth:opening>1?.89:1});
         profiles.push(profile());
       }
       return {source,profiles,edges,inhale};
     },{clip,index,images:{frame:frame.toString('base64'),...lipSources(read)}});
     assert.ok(result.source.every(y=>y>-20)&&result.source[38]>result.source[0]);
     assert.deepEqual(result.inhale,result.edges,name);
     for(const profile of result.profiles)assert.deepEqual(profile,result.source,name);
   }
 }finally{await browser.close();}
});

test('発話後に顔が静止している間は閉じ口の重心が上下に0.3画素以上跳ねない',async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
   const page=await browser.newPage(),read=await loadLipRenderer(page);
   const graph=require('../avatar/rose/videos/videos.json');
   const results=await page.evaluate(async({graph,src})=>{
     const core=AITuberAvatarCore,closed=new Image();
     closed.src='data:image/png;base64,'+src;
     await closed.decode();
     const canvas=document.createElement('canvas');
     canvas.width=480;canvas.height=480;
     const ctx=canvas.getContext('2d',{willReadFrequently:true});
     const rest=graph.clips.findIndex(c=>c.from===graph.home);
     const video={graph,rest,mouths:{closed}},character={video};
     const duration=4.16;
     const speech={...core.videoSpeech(graph,[{gesture:'shy',anchor:.16}],duration),duration};
     function center(state,pose){
       ctx.resetTransform();ctx.fillStyle='#fff7ee';ctx.fillRect(0,0,480,480);
       video.frameMatrix=core.mouthMatrix(pose,0,0);
       window.paint(ctx,video,pose,state);
       const data=ctx.getImageData(212,198,50,28).data;
       let sum=0,moment=0;
       for(let i=0;i<data.length;i+=4){
         const gray=.299*data[i]+.587*data[i+1]+.114*data[i+2];
         const weight=Math.max(0,235-gray);
         sum+=weight;moment+=weight*Math.floor(i/200);
       }
       return 198+moment/sum;
     }
     const ys=[];
     for(let i=0;i<=120;i++){
       const state=AITuberAvatarPlayer.frameState({character,speech},duration+i/60,0);
       video.poseClip=graph.clips[state.clip];video.poseTime=state.time;
       const pose=core.mouthPoseAt(video.poseClip,video.poseTime);
       ys.push(center(state,pose));
     }
     const state=AITuberAvatarPlayer.frameState({character,speech},duration+1,0);
     const pose=core.mouthPoseAt(graph.clips[rest],0);
     const base=center(state,pose),large=center(state,{...pose,y:pose.y+9})-base;
     // うなずきの途中で待機位置を通っても、顔の移動を追い続ける。
     video.poseClip={fps:24,frames:Array.from({length:25},(_,i)=>[pose.x,pose.y+i/2,pose.angle,pose.scale])};
     video.poseTime=4/24;
     return {ys,large,moving:center(state,{...pose,y:pose.y+2})-base};
   },{graph,src:lipSources(read).closed});
   const jumps=results.ys.slice(1).map((y,i)=>Math.abs(y-results.ys[i]));
   assert.ok(Math.max(...jumps)<.3,'Vertical jump: '+Math.max(...jumps));
   assert.ok(Math.abs(results.moving-2)<.1,'Head motion near rest was lost');
   assert.ok(Math.abs(results.large-9)<.1,'Large head motion was lost');
 }finally{await browser.close();}
});
