const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const base=process.env.AITUBER_TEST_URL||'http://127.0.0.1:17863';

test('自動発話中に手動OFFしても音声を最後まで再生する',{timeout:40000},async()=>{
 const count=48000*10,audio=Buffer.alloc(44+count*2);
 audio.write('RIFF',0);audio.writeUInt32LE(audio.length-8,4);audio.write('WAVEfmt ',8);audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22);audio.writeUInt32LE(48000,24);audio.writeUInt32LE(96000,28);audio.writeUInt16LE(2,32);audio.writeUInt16LE(16,34);audio.write('data',36);audio.writeUInt32LE(count*2,40);
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--autoplay-policy=no-user-gesture-required']});
 try{
  const page=await browser.newPage();const messages=[];let peer,release;
  await page.route('**/api/audio/flag-test',async route=>{
   await new Promise(resolve=>{release=resolve;});
   await route.fulfill({contentType:'audio/wav',body:audio});
  });
  await page.routeWebSocket('**/ws?*',ws=>{
   peer=ws;ws.onMessage(raw=>{const event=JSON.parse(raw);messages.push(event);if(event.type==='ping')ws.send(JSON.stringify({type:'pong'}));});
   ws.send(JSON.stringify({type:'hello',owner:true,generation:0,flag_lead:.3,audio_lead:.15,off_lead:.2,max_idle_overlap:.3}));
  });
  await page.goto(base+'/'+encodeURIComponent('ブラウン管TV_配信プラットフォーム.html'));
  await page.waitForFunction(()=>AITuberTV.snapshot().device==='running'&&speechVideo.readyState>=2&&!video.paused);
  await page.evaluate(()=>{$('speed').value='2';$('speed').dispatchEvent(new Event('input'));});
  peer.send(JSON.stringify({type:'utterance',id:'flag-test',generation:0,url:'/api/audio/flag-test'}));
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#speechFlag').isDisabled(),false);
  await page.locator('#speechFlag').check();
  await page.locator('#speechFlag').uncheck();
  await page.waitForTimeout(100);release();
  await page.waitForFunction(()=>AITuberTV.snapshot().phase==='prepared');
  await page.evaluate(()=>{window.AITuberTV.beforeSwitch();video.currentTime=video.duration-.5;});
  await page.waitForFunction(()=>AITuberTV.snapshot().phase==='playing');
  assert.equal(await page.locator('#speechFlag').isDisabled(),false);
  await page.locator('#speechFlag').uncheck();
  assert.equal(await page.evaluate(()=>speechFlag),false);
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(()=>speechFlag),false);
  assert.equal(await page.evaluate(()=>AITuberTV.snapshot().phase),'playing');
  await page.locator('#speechFlag').check();
  assert.equal(await page.evaluate(()=>speechFlag),true);
  await page.locator('#speechFlag').uncheck();
  assert.equal(await page.evaluate(()=>speechFlag),false);
  await page.waitForFunction(()=>AITuberTV.snapshot().phase==='draining');
  assert.equal(await page.locator('#speechFlag').isDisabled(),false);
  await page.waitForFunction(()=>AITuberTV.snapshot().id===null,{},{timeout:20000});
  assert.equal(await page.locator('#speechFlag').isDisabled(),false);
  assert.ok(!messages.some(event=>['cancelled','failed'].includes(event.type)));
  assert.ok(messages.some(event=>event.type==='audio_ended'));
  assert.ok(messages.some(event=>event.type==='ended'));
 }finally{await browser.close();}
});

test('手動の発話フラグON/OFFを保持し動画終端で切り替える',{timeout:40000},async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--autoplay-policy=no-user-gesture-required']});
 try{
  const page=await browser.newPage();
  await page.routeWebSocket('**/ws?*',ws=>{
   ws.onMessage(raw=>{if(JSON.parse(raw).type==='ping')ws.send(JSON.stringify({type:'pong'}));});
   ws.send(JSON.stringify({type:'hello',owner:true,generation:0}));
  });
  await page.goto(base+'/'+encodeURIComponent('ブラウン管TV_配信プラットフォーム.html'));
  await page.waitForFunction(()=>speechVideo.readyState>=2&&videos.every(v=>v.readyState>=2));
  await page.locator('#speechFlag').check();
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#speechFlag').isChecked(),true);
  assert.equal(await page.evaluate(()=>speechFlag),true);
  assert.equal(await page.evaluate(()=>video===speechVideo),false);
  await page.evaluate(()=>{video.currentTime=video.duration-.4;});
  await page.waitForFunction(()=>video===speechVideo&&!pendingTransition);
  await page.evaluate(()=>{video.currentTime=video.duration-.4;});
  await page.waitForFunction(()=>video===speechVideo&&!pendingTransition&&video.currentTime<.3);
  assert.equal(await page.locator('#speechFlag').isChecked(),true);
  await page.locator('#speechFlag').uncheck();
  assert.equal(await page.evaluate(()=>video===speechVideo),true);
  await page.evaluate(()=>{video.currentTime=video.duration-.4;});
  await page.waitForFunction(()=>video!==speechVideo&&!pendingTransition);
  assert.equal(await page.locator('#speechFlag').isChecked(),false);
 }finally{await browser.close();}
});
