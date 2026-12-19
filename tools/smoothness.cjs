// リポジトリ直下で起動。測定中だけローカルの素材を配信する。
const fs=require('node:fs'),http=require('node:http'),path=require('node:path');
function sample(rows,hz,phase=0){
 const out=[];
 for(let k=0,j=0;;k++){
  const t=rows[0].t+(k+phase)*1000/hz;
  if(t>rows.at(-1).t+1e-6)return out;
  while(j+1<rows.length&&rows[j+1].t<=t+1e-6)j++;
  out.push(rows[j]);
 }
}
function steps(rows){
 return rows.slice(1).flatMap((r,i)=>r.file===rows[i].file?[r.i-rows[i].i]:[]);
}
function pair(x,first,last){
 if(!(x>=first&&x<=last))return null;
 return [Math.floor(x),Math.ceil(x),x%1];
}
module.exports={sample,steps,pair,serve,run};

// 試作は切れ目のない検証区間に限定し、前後の絵をあらかじめメモリに置く。
async function prepareBlend(file){
 const bytes=await (await fetch('/frames')).arrayBuffer();
 const size=480*480*4,first=90,last=400;
 if(bytes.byteLength!==size*(last-first+1))throw new Error('Incomplete frame data');
 const frames=[];
 for(let i=first;i<=last;i++){
  const pixels=new Uint8ClampedArray(bytes,(i-first)*size,size);
  frames[i]=await createImageBitmap(new ImageData(pixels,480));
 }
 const canvas=document.createElement('canvas');
 canvas.width=canvas.height=480;
 const ctx=canvas.getContext('2d');
 let prev;
 window.mixBody=(el,pts)=>{
  if(decodeURIComponent(el.src.split('/').pop())!==file||el.paused||el.seeking){prev=null;return null;}
  const t=document.timeline.currentTime;
  // 表示時計から求めた出力時刻を、実コマから大きく離れたときだけ合わせ直す。
  let x=pts*96;
  if(prev?.el===el&&pts>=prev.pts&&pts-prev.pts<.05){
   const predicted=prev.x+(t-prev.t)*.096*el.playbackRate;
   if(Math.abs(predicted-x)<2)x=predicted;
  }
  prev={el,t,x,pts};
  const indices=window.blendPair(x,first,last);
  if(!indices)return null;
  const [a,b,f]=indices;
  ctx.globalAlpha=1;ctx.drawImage(frames[a],0,0);
  if(f){ctx.globalAlpha=f;ctx.drawImage(frames[b],0,0);}
  return {image:canvas,time:x/96};
 };
}

const port=process.argv.includes('tvBlend')?17892:17891;
const base='http://127.0.0.1:'+port,clip='待機→待機_話す1.mp4';
function serve(req,res){
 if(req.url==='/frames'&&process.argv.includes('tvBlend')){
  const ff=require('node:child_process').spawn('ffmpeg',['-loglevel','error','-threads','2','-i',path.join('avatar/rose/videos',clip),'-vf','trim=start_frame=90:end_frame=401','-pix_fmt','rgba','-f','rawvideo','-'],{windowsHide:true});
  res.writeHead(200,{'Content-Type':'application/octet-stream'});
  ff.stdout.pipe(res);res.on('close',()=>ff.kill());return;
 }
 const name=decodeURIComponent(new URL(req.url,base).pathname.slice(1));
 if(name.includes(".env")||!/^(web\/|avatar\/rose\/|[^/]+$)/.test(name)||/\.\.|\\|:|token|key/i.test(name)||!/\.(html|js|png|json|mp4|webp)$/i.test(name)){
  res.writeHead(404).end();return;
 }
 const file=name==='original.mp4'?path.join(process.argv[2],clip):name;
 const size=fs.statSync(file,{throwIfNoEntry:false})?.size;
 if(!size){res.writeHead(404).end();return;}
 const m=req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
 const start=m?+m[1]:0,end=m?.[2]?Math.min(+m[2],size-1):size-1;
 const type={html:'text/html; charset=utf-8',js:'text/javascript',json:'application/json',mp4:'video/mp4'}[path.extname(name).slice(1)]||'image/png';
 if(m)res.setHeader('Content-Range',`bytes ${start}-${end}/${size}`);
 res.writeHead(m?206:200,{'Content-Type':type,'Accept-Ranges':'bytes','Content-Length':end-start+1});
 const stream=fs.createReadStream(file,{start,end});
 res.on('close',()=>stream.destroy());stream.pipe(res);
}

function install(){
 window.rows=[];window.seeks=0;
 const meta=new WeakMap();
 const thumbnail=document.createElement('canvas');
 thumbnail.width=thumbnail.height=120;
 const ctx=thumbnail.getContext('2d',{willReadFrequently:true});
 function measure(source){
  if(!location.search.includes('pixels')&&!window.measureBody)return;
  ctx.drawImage(source,0,0,120,120);
  const rgba=ctx.getImageData(0,0,120,120).data;
  let sum=0;
  for(let j=0;j<rgba.length;j+=4)sum+=Math.abs(.299*(rgba[j]-(measure.last?.[j]??0))+.587*(rgba[j+1]-(measure.last?.[j+1]??0))+.114*(rgba[j+2]-(measure.last?.[j+2]??0)));
  measure.last=rgba;
  rows.at(-1).mad=sum/14400;
 }
 let passive=false,loadOnly=false,cost=0;
 function watch(v){
  if(passive)return;
  if(!meta.has(v)){
   meta.set(v,{});v.addEventListener("seeking",()=>seeks++);
   v.requestVideoFrameCallback(function next(now,m){
    meta.set(v,{media:m.mediaTime,lag:now-m.expectedDisplayTime});
    v.requestVideoFrameCallback(next);
   });
  }
 }
 function frame(v){
  watch(v);
  const f=new VideoFrame(v),i=Math.round(f.timestamp*.000096);
  f.close();
  return {i,file:decodeURIComponent(v.src.split('/').pop()),rate:v.playbackRate,...meta.get(v)};
 }
 window.plain=v=>{
  function tick(){
   if(v.readyState>=2&&!v.paused){rows.push({t:document.timeline.currentTime,wall:performance.now(),...frame(v)});measure(v);}
   if(!v.ended)requestAnimationFrame(tick);
  }
  tick();
 };
 const proto=CanvasRenderingContext2D.prototype,draw=proto.drawImage;
 const body=new WeakMap();
 proto.drawImage=function(v,...args){
  if(!loadOnly&&v instanceof HTMLVideoElement&&v.src.includes('/rose/videos/')){
   const start=performance.now();
   body.set(this.canvas,frame(v));
   cost+=performance.now()-start;
  }
  return draw.call(this,v,...args);
 };
 window.track=mode=>{
  window.measureBody=mode.endsWith('Pixels');
  loadOnly=mode.includes("Load");
  passive=mode==="tvPassive";
  const p=AITuberAvatarPlayer,render=p.render;
  p.render=function(c,s){
   if(mode==="tvFresh"&&c.video)c.video.poseTime=null;
   cost=0;
   const start=performance.now();
   const out=render(c,s);
   const ms=performance.now()-start-cost,v=c.video;
   let b=body.get(v?.bodyFrame);
   if(v?.poseElement&&(loadOnly||v.poseExact)){
    const el=v.poseElement;
    if(!loadOnly)watch(el);
    b={i:Math.round(v.poseTime*96),file:decodeURIComponent(el.src.split('/').pop()),rate:el.playbackRate,...meta.get(el)};
   }
   const pos=AITuberTV.snapshot().avatar?.position;
   if(b&&pos>=0&&pos<80&&Number.isFinite(pos)){
    rows.push({t:document.timeline.currentTime,wall:performance.now(),...b,ms,live:(passive||mode==="tvPair")&&v.active.readyState>=2?frame(v.active).i:undefined,seeks,pos,hold:!!s.hold,plan:s.rate,shown:v.poseTime,seek:!!v.poseElement?.seeking});
   }
   if(b&&rows.length&&pos>=0&&pos<80){
    const row=rows.at(-1);
    row.weight=v.phase?.weight;
    row.offset=Math.abs(v.framePose.x-AITuberAvatarCore.mouthPoseAt(v.poseClip,v.poseTime).x);
    measure(v.bodyFrame);
   }
   return out;
  };
 };
}
async function run(browser,mode,monitor){
 const page=await browser.newPage({viewport:{width:1280,height:720}});
 page.on('pageerror',e=>console.error(e.message));
 page.on('response',r=>{if(r.status()>=400)console.error(r.url())});
 await page.addInitScript(install);
 let peer,stalls=0,corrections=0;
 if(mode==='tvBlend'){
  await page.addInitScript({content:'window.blendPair='+pair.toString()});
  const body=fs.readFileSync('web/avatar-player.js','utf8')
   .replace('const shown=exact?', 'const mix=exact&&window.mixBody?.(element,frame.timestamp/1e6);const shown=mix?mix.time:exact?')
   .replace('let source=exact?frame:element','let source=mix?mix.image:exact?frame:element');
  if(!body.includes('mix.image'))throw new Error('Blend hook missing');
  await page.route('**/web/avatar-player.js*',r=>r.fulfill({contentType:'text/javascript',body}));
 }
 if(mode.includes('Old')){
  const body=require('node:child_process').execFileSync('git',['show','f8ad245:web/avatar-player.js']);
  await page.route('**/web/avatar-player.js*',r=>r.fulfill({contentType:'text/javascript',body}));
 }
 await page.routeWebSocket('**/ws?*',ws=>{
  peer=ws;
  ws.onMessage(raw=>{const e=JSON.parse(raw);if(e.kind==='stall')stalls++;if(e.kind==='seek')corrections++;if(e.type==='ping')ws.send('{"type":"pong"}')});
  ws.send(JSON.stringify({type:'hello',owner:true,generation:0,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3}));
 });
 if(mode.startsWith('tv')){
  const duration=mode.includes('Load')?74:mode.endsWith('G')?8:5.135;
  const wav=require('node:child_process').execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=frequency=220:duration='+duration,'-f','wav','-'],{maxBuffer:10e6});
  await page.route('**/api/audio/*',r=>r.fulfill({contentType:'audio/wav',body:wav}));
  await page.goto(base+'/ブラウン管TV_配信プラットフォーム.html'+(mode.includes('Phase')?'?probe=phase':''));
  await page.waitForFunction(()=>window.AITuberTV?.snapshot().device==='running'&&videos.every(v=>v.readyState>=2));
  if(mode==='tvBlend')await page.evaluate(prepareBlend,clip);
  await page.evaluate(mode=>{track(mode);if(mode==='tv0')state.blur=0;video.currentTime=video.duration-2},mode);
  if(mode.endsWith('Rec'))await page.evaluate(()=>{
   const stream=document.getElementById('crtCanvas').captureStream(60);
   const rec=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8',videoBitsPerSecond:3500000});
   window.recording=new Promise(resolve=>{
    const parts=[];
    rec.ondataavailable=e=>parts.push(e.data);
    rec.onstop=()=>{
     const reader=new FileReader();
     reader.onload=()=>resolve(reader.result.split(',')[1]);
     reader.readAsDataURL(new Blob(parts));
     stream.getTracks().forEach(t=>t.stop());
    };
   });
   window.startClip=()=>{rec.start();setTimeout(()=>rec.stop(),3000);};
  });
  await page.waitForFunction(()=>!video.seeking);
  peer.send(JSON.stringify({type:'utterance',id:'smooth',generation:0,mode:'avatar',url:'/api/audio/test',manifest:'/avatar/rose/manifest.json',gestures:mode.endsWith('G')?[{gesture:'deny',anchor:1},{gesture:'palm_up',anchor:4}]:[]}));
  await page.waitForFunction(()=>rows.length>0);
  if(monitor)await monitor(page,true);
  if(mode.endsWith('Rec'))await page.evaluate(()=>startClip());
  await page.waitForFunction(()=>AITuberTV.snapshot().id===null,null,{timeout:90000});
  if(monitor)await monitor(page,false);
  if(mode.endsWith('Rec'))fs.writeFileSync(process.argv[3]+'.'+mode+'.webm',Buffer.from(await page.evaluate(()=>recording),'base64'),{flag:'wx'});
 }else{
  await page.route(base+'/plain',r=>r.fulfill({contentType:'text/html',body:'<video muted></video>'}));
  await page.goto(base+'/plain');
  await page.evaluate(async ([url,pixels])=>{window.measureBody=pixels;const v=document.querySelector('video');v.src=url;await v.play();plain(v)},[mode.startsWith('src')?'original.mp4':'avatar/rose/videos/'+clip,mode.endsWith('Pixels')]);
  await page.waitForFunction(()=>document.querySelector('video').ended);
 }
 const rows=await page.evaluate(()=>rows);
 await page.close();
 console.log(mode,rows.length,{stalls,corrections});
 if(!rows.length)throw new Error('Missing frames');
 Object.assign(rows.at(-1),{stalls,corrections});
 return rows;
}
async function main(){
 const server=http.createServer(serve).listen(port,'127.0.0.1');
 try{
  const browser=await require('playwright').chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',args:['--autoplay-policy=no-user-gesture-required']});
  try{
   console.log(browser.version());
   for(const mode of process.argv.slice(4)){
    const rows=await run(browser,mode);
    fs.appendFileSync(process.argv[3],JSON.stringify({mode,rows})+'\n');
   }
  }finally{await browser.close()}
 }finally{server.close()}
}
if(require.main===module)main();
