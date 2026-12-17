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
module.exports={sample,steps};

const base='http://127.0.0.1:17891',clip='待機→待機_話す1.mp4';
function serve(req,res){
 const name=decodeURIComponent(new URL(req.url,base).pathname.slice(1));
 if(name.includes(".env")||!/^(web\/|avatar\/rose\/|[^/]+$)/.test(name)||/\.\.|\\|:|token|key/i.test(name)||!/.(html|js|png|json|mp4|webp)$/i.test(name)){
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
 let passive=false;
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
   if(v.readyState>=2&&!v.paused)rows.push({t:document.timeline.currentTime,wall:performance.now(),...frame(v)});
   if(!v.ended)requestAnimationFrame(tick);
  }
  tick();
 };
 const proto=CanvasRenderingContext2D.prototype,draw=proto.drawImage;
 const body=new WeakMap();
 proto.drawImage=function(v,...args){
  if(v instanceof HTMLVideoElement&&v.src.includes('/rose/videos/'))body.set(this.canvas,frame(v));
  return draw.call(this,v,...args);
 };
 window.track=mode=>{
  passive=mode==="tvPassive";
  const p=AITuberAvatarPlayer,render=p.render;
  p.render=function(c,s){
   if(mode==="tvFresh"&&c.video)c.video.poseTime=null;
   const out=render(c,s),v=c.video,b=body.get(v?.bodyFrame);
   const pos=AITuberTV.snapshot().avatar?.position;
   if(b&&pos>=0&&pos<8&&Number.isFinite(pos)){
    rows.push({t:document.timeline.currentTime,wall:performance.now(),...b,live:(passive||mode==="tvPair")&&v.active.readyState>=2?frame(v.active).i:undefined,seeks,pos,hold:!!s.hold,plan:s.rate,shown:v.poseTime,seek:!!v.poseElement?.seeking});
   }
   return out;
  };
 };
}
async function run(browser,mode){
 const page=await browser.newPage({viewport:{width:1280,height:720}});
 page.on('pageerror',e=>console.error(e.message));
 page.on('response',r=>{if(r.status()>=400)console.error(r.url())});
 await page.addInitScript(install);
 let peer;
 await page.routeWebSocket('**/ws?*',ws=>{
  peer=ws;
  ws.onMessage(raw=>{if(JSON.parse(raw).type==='ping')ws.send('{"type":"pong"}')});
  ws.send(JSON.stringify({type:'hello',owner:true,generation:0,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3}));
 });
 if(mode.startsWith('tv')){
  const wav=require('node:child_process').execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=frequency=220:duration='+(mode==='tvG'?8:5.135),'-f','wav','-']);
  await page.route('**/api/audio/*',r=>r.fulfill({contentType:'audio/wav',body:wav}));
  await page.goto(base+'/ブラウン管TV_配信プラットフォーム.html');
  await page.waitForFunction(()=>window.AITuberTV?.snapshot().device==='running'&&videos.every(v=>v.readyState>=2));
  await page.evaluate(mode=>{track(mode);if(mode==='tv0')state.blur=0;video.currentTime=video.duration-2},mode);
  await page.waitForFunction(()=>!video.seeking);
  peer.send(JSON.stringify({type:'utterance',id:'smooth',generation:0,mode:'avatar',url:'/api/audio/test',manifest:'/avatar/rose/manifest.json',gestures:mode==='tvG'?[{gesture:'deny',anchor:1},{gesture:'palm_up',anchor:4}]:[]}));
  await page.waitForFunction(()=>rows.length>0);
  await page.waitForFunction(()=>AITuberTV.snapshot().id===null);
 }else{
  await page.route(base+'/plain',r=>r.fulfill({contentType:'text/html',body:'<video muted></video>'}));
  await page.goto(base+'/plain');
  await page.evaluate(async url=>{const v=document.querySelector('video');v.src=url;await v.play();plain(v)},mode==='src'?'original.mp4':'avatar/rose/videos/'+clip);
  await page.waitForFunction(()=>document.querySelector('video').ended);
 }
 const rows=await page.evaluate(()=>rows);
 await page.close();
 console.log(mode,rows.length,rows[0],[...new Set(rows.map(r=>r.file))]);
 return rows;
}
async function main(){
 const server=http.createServer(serve).listen(17891,'127.0.0.1');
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
