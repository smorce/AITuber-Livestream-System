const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const src=require('node:fs').readFileSync('web/avatar-player.js','utf8');

test('WebGLの実画素で口・高コントラストの線・切替を保護し、弱い差だけを混ぜる',async()=>{
 const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});
 try{
  const page=await browser.newPage();
  await page.addScriptTag({content:src.slice(src.indexOf('function bodyPhase('),src.indexOf('function drawBody('))});
  const result=await page.evaluate(()=>{
   const filter=phaseRenderer(480,480),el={playbackRate:1},clip={};
   const input=document.createElement('canvas'),out=document.createElement('canvas');
   input.width=input.height=out.width=out.height=480;
   const a=input.getContext('2d'),b=out.getContext('2d');
   function render(i,shade,id){
    a.fillStyle='rgb('+[shade,shade,shade].join(',')+')';a.fillRect(0,0,480,480);
    a.fillStyle=i?'white':'black';a.fillRect(10,35,4,12);
    const frame=new VideoFrame(input,{timestamp:Math.round(i/96*1e6)});
    try{b.drawImage(filter(frame,el,id,i/96,i*1000/96,{x:200,y:100}),0,0);}
    finally{frame.close();}
    const px=(x,y)=>b.getImageData(x,y,1,1).data[0];
    return [px(200,100),px(200,370),px(11,40)];
   }
   render(0,100,clip);
   return [render(2,120,clip),render(4,130,{})];
  });
  assert.equal(result[0][0],120);
  assert.ok(result[0][1]<120&&result[0][1]>100);
  assert.equal(result[0][2],255);
  assert.deepEqual(result[1],[130,130,255]);
 }finally{await browser.close();}
});
