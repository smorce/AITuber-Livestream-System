// 本番サーバー（17863）で、画面付きの Chrome（DevTools 表示）のチャット画面から実際に送り、
// TV の画面のコンソール警告・エラーと失敗した通信を記録する。LLM・音声合成・再生まで本物の流れを通す。
// 使い方: node drive.cjs <プロファイルのフォルダー> <ラベル> [文章のファイル（1行1件）] [--reload-at N] [--rounds N] [--traces N]
// --traces N: Chrome 内部の記録を回し続け、止まりが出るたびに直前の分を <プロファイル>-trace-*.json に残す（N 件まで。最後にも 1 件残す）。
const {chromium}=require('playwright');
const fs=require('fs');
const resources=require('./resources.cjs');
const base=process.env.AITUBER_URL||'http://127.0.0.1:17863';
const args=process.argv.slice(2);
const option=(name,fallback)=>{const i=args.indexOf(name);if(i<0)return fallback;const v=args[i+1];args.splice(i,2);return v;};
const reloadAt=+option('--reload-at',-1),rounds=+option('--rounds',0),traces=+option('--traces',0);
const [profile,label='run',promptFile]=args;
if(!profile){console.error('usage: node drive.cjs <profile-dir> <label> [prompts.txt] [--reload-at N] [--rounds N]');process.exit(2);}
let prompts=promptFile?fs.readFileSync(promptFile,'utf8').split(/\r?\n/).map(s=>s.trim()).filter(Boolean):
 ['こんにちは！今日も来てくれてありがとう、とお礼を言ってください。','驚いたときのリアクションを短く見せてください。','ちょっと照れながら自己紹介してください。',
  '今日の配信のテーマを、手を広げて説明する感じで話してください。','困った顔で「うーん、どうしよう」と悩んでみてください。','やる気を見せて「がんばるぞ！」と意気込んでください。',
  '考え込みながら、好きな食べ物について話してください。','最後に笑顔で手を振って、またねと挨拶してください。'];
if(rounds)prompts=Array.from({length:rounds},(_,i)=>prompts[i%prompts.length]);
const reloadIndex=reloadAt>=0?reloadAt:Math.floor(prompts.length/2);
const finished=/音声再生完了|失敗|中止/;
(async()=>{
 // TV の画面とチャットは別々のウィンドウにし、重ならないよう左右に並べる（同じウィンドウの別タブにすると、
 // 裏に回った TV のタブは hidden=false のまま描画が約 2fps に絞られ、本物でない止まりが出る）。
 const launch=(dir,x,width,extra=[])=>chromium.launchPersistentContext(dir,{executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:false,viewport:null,
   args:['--autoplay-policy=no-user-gesture-required','--no-first-run',`--window-position=${x},0`,`--window-size=${width},1030`,...extra]});
 const ctx=await launch(profile,0,1240,['--auto-open-devtools-for-tabs']);
 const chatCtx=await launch(profile+'-chat',1240,680);
 const log=[];const t0=Date.now();
 const note=(kind,text)=>{log.push({t:+((Date.now()-t0)/1000).toFixed(1),at:new Date().toISOString(),kind,text});console.log(kind,text.slice(0,200));};
 const sampler=resources.start(r=>log.push({t:+((Date.now()-t0)/1000).toFixed(1),at:new Date().toISOString(),kind:'resource',text:'',...r}));
 const watch=page=>{
  page.on('console',m=>{if(['warning','error'].includes(m.type()))note('console.'+m.type(),m.text());});
  page.on('requestfailed',r=>{const e=r.failure()?.errorText;if(e!=='net::ERR_ABORTED')note('requestfailed',decodeURIComponent(r.url().replace(base,''))+' '+e);});
  page.on('response',r=>{if(r.status()>=400)note('http'+r.status(),decodeURIComponent(r.url().replace(base,'')));});
  page.on('pageerror',e=>note('pageerror',e.message));
 };
 const tvUrl=base+'/'+encodeURIComponent('ブラウン管TV_配信プラットフォーム.html')+'?autoplay=1&v=lipsync-1';
 const ready=page=>page.waitForFunction(()=>window.AITuberTV?.snapshot().device==='running',{},{timeout:60000});
 // TV の画面の描画（rAF）が 0.2 秒より空いたときと、見える・見えないの切り替わりを記録する（Chrome がタブを隠れたとみなすと描画が止まる）。
 await ctx.addInitScript(()=>{
  if(!location.pathname.includes('%E3%83%96')&&!location.pathname.includes('ブラウン管'))return;
  // ページの処理が描画を止めたときは longtask に出る。rAF だけが空いて longtask がなければ、止めたのはページの外（GPU プロセスなど）。
  new PerformanceObserver(l=>{for(const e of l.getEntries())if(e.duration>=100)console.log(`[probe] longtask ${(e.duration/1000).toFixed(2)}s start=${(e.startTime/1000).toFixed(3)}`);}).observe({type:'longtask',buffered:true});
  let last=performance.now();
  const loop=now=>{if(now-last>200)console.log(`[probe] raf gap ${((now-last)/1000).toFixed(2)}s hidden=${document.hidden} focus=${document.hasFocus()}`);last=now;requestAnimationFrame(loop);};
  requestAnimationFrame(loop);
  document.addEventListener('visibilitychange',()=>console.log(`[probe] visibility ${document.visibilityState}`));
  // 動画の play() から最初のコマが出るまで（play-latency）と、コマの時刻が実際に進むまで（moving）の時間、
  // その前に最後に seek・読み込み開始してからの経過（idle）を記録する。用意済みの 1 コマだけ出て止まる形は moving に出る。
  const P=HTMLMediaElement.prototype,seen=new WeakMap();
  const touch=el=>seen.set(el,performance.now());
  const time=Object.getOwnPropertyDescriptor(P,'currentTime'),src=Object.getOwnPropertyDescriptor(P,'src');
  Object.defineProperty(P,'currentTime',{...time,set(v){touch(this);time.set.call(this,v);}});
  Object.defineProperty(P,'src',{...src,set(v){touch(this);src.set.call(this,v);}});
  // 速度 0 で待たせていた動画は、play() ではなく速度を戻したときが再生の始まり。
  const measure=function(){
   if(this instanceof HTMLVideoElement&&this.requestVideoFrameCallback&&!this.isConnected){
    const t0=performance.now(),idle=seen.has(this)?(t0-seen.get(this))/1000:null,ready=this.readyState,at=this.currentTime;
    this.requestVideoFrameCallback(()=>{const ms=performance.now()-t0;console.log(`[probe] play-latency ${(ms/1000).toFixed(2)}s idle=${idle?.toFixed(1)}s ready=${ready} at=${at.toFixed(2)} ${decodeURIComponent(this.src.split('/').pop())}`);});
    const file=decodeURIComponent(this.src.split('/').pop());let first=null,frames=0;
    const step=(now,meta)=>{
     first??=meta.mediaTime;frames++;
     if(meta.mediaTime-first>=.04)console.log(`[probe] moving ${((performance.now()-t0)/1000).toFixed(2)}s frames=${frames} idle=${idle?.toFixed(1)}s ${file}`);
     else if(!this.paused)this.requestVideoFrameCallback(step);
    };
    this.requestVideoFrameCallback(step);
   }
  };
  const play=P.play,rate=Object.getOwnPropertyDescriptor(P,'playbackRate');
  P.play=function(){if(this.paused&&this.playbackRate>0)measure.call(this);return play.call(this);};
  Object.defineProperty(P,'playbackRate',{...rate,set(v){if(v>0&&!this.paused&&rate.get.call(this)===0)measure.call(this);rate.set.call(this,v);}});
 });
 const tv=ctx.pages()[0]||await ctx.newPage();watch(tv);
 tv.on('console',m=>{if(m.text().startsWith('[probe]'))note('probe',m.text());});
 await tv.goto(tvUrl);await ready(tv);
 const cdp=traces?await ctx.newCDPSession(tv):null;let dumping=null,dumped=0;
 const startTrace=()=>cdp.send('Tracing.start',{transferMode:'ReturnAsStream',traceConfig:{recordMode:'recordContinuously',traceBufferSizeInKb:100000,
  includedCategories:['media','gpu','toplevel','viz','cc','blink.user_timing','devtools.timeline'],excludedCategories:['*']}});
 const dumpTrace=async name=>{
  const complete=new Promise(done=>cdp.once('Tracing.tracingComplete',done));
  await cdp.send('Tracing.end');const {stream}=await complete;
  const out=fs.createWriteStream(`${profile}-trace-${name}.json`);
  for(;;){const part=await cdp.send('IO.read',{handle:stream});out.write(part.base64Encoded?Buffer.from(part.data,'base64'):part.data);if(part.eof)break;}
  await cdp.send('IO.close',{handle:stream});await new Promise(done=>out.end(done));
 };
 if(cdp){
  await startTrace();
  tv.on('console',m=>{
   if(dumping||dumped>=traces||!m.text().includes('アバターの体の映像が止まりました'))return;
   dumping=dumpTrace(++dumped).then(startTrace).catch(e=>note('step','トレースの保存に失敗: '+e.message)).finally(()=>{dumping=null;});
  });
 }
 const chat=chatCtx.pages()[0]||await chatCtx.newPage();watch(chat);
 await chat.goto(base+'/');await chat.waitForSelector('#input');
 // チャット画面は音声の行を 40 件までしか残さないので、行の数ではなく、送る前になかった行の完了を待つ。
 const ids=()=>chat.evaluate(()=>[...document.querySelectorAll('[data-speech-id]')].map(r=>r.dataset.speechId));
 for(let i=0;i<prompts.length;i++){
  if(i===reloadIndex&&i>0){note('step','TV の画面を開き直す');await tv.reload();await ready(tv);}
  const before=await ids();
  await chat.fill('#input',prompts[i]);await chat.press('#input','Enter');
  note('step',`送信 ${i+1}/${prompts.length}: ${prompts[i]}`);
  await chat.waitForFunction(([old,re])=>[...document.querySelectorAll('[data-speech-id]')].some(r=>!old.includes(r.dataset.speechId)&&new RegExp(re).test(r.textContent)),[before,finished.source],{timeout:240000,polling:500})
   .catch(()=>note('step','完了待ちがタイムアウト'));
  note('step','状態: '+await chat.evaluate(()=>[...document.querySelectorAll('[data-speech-id]')].pop()?.textContent??''));
  await tv.waitForTimeout(1500);
 }
 if(cdp){await dumping;await dumpTrace('end').catch(e=>note('step','トレースの保存に失敗: '+e.message));}
 await tv.screenshot({path:profile+'-tv.png'});
 sampler.stop();
 const used=log.filter(e=>e.kind==='resource'),edge=(name,pick)=>{const v=used.map(e=>e[name]).filter(Number.isFinite);return v.length?pick(...v):null;};
 const has=s=>log.filter(e=>e.text.includes(s)).length;
 const summary={label,sent:prompts.length,ERR_CACHE:has('ERR_CACHE_OPERATION_NOT_SUPPORTED'),stalls:has('アバターの体の映像が止まりました'),
  rafGaps:log.filter(e=>e.text.startsWith('[probe] raf gap')).length,hidden:has('[probe] visibility hidden'),
  http4xx:log.filter(e=>/^http4/.test(e.kind)).length,requestfailed:log.filter(e=>e.kind==='requestfailed').length,
  errors:log.filter(e=>e.kind==='console.error'||e.kind==='pageerror').length,warnings:log.filter(e=>e.kind==='console.warning').length,timeouts:has('タイムアウト'),
  memFreeGBMin:edge('memFreeGB',Math.min),cpuFreePctMin:edge('cpuFreePct',Math.min),gpuFreePctMin:edge('gpuFreePct',Math.min),
  gpuDecFreePctMin:edge('gpuDecFreePct',Math.min),gpuMemFreeGBMin:edge('gpuMemFreeGB',Math.min),cDriveFreeGBMin:edge('cDriveFreeGB',Math.min)};
 fs.writeFileSync(profile+'-log.json',JSON.stringify({summary,log},null,1));
 console.log('SUMMARY',JSON.stringify(summary));
 await chatCtx.close();await ctx.close();
})().catch(e=>{console.error(e);process.exit(1);});
