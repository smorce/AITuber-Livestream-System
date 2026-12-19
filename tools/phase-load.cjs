// 画素読み戻しなし。ChromeのプロセスCPU時間、JSヒープ、GPU全体の使用率を記録する。
const {serve,run}=require('./smoothness.cjs');
async function main(){
 const server=require('node:http').createServer(serve).listen(17891,'127.0.0.1');
 const browser=await require('playwright').chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',args:['--autoplay-policy=no-user-gesture-required']});
 try{
  const cdp=await browser.newBrowserCDPSession();
  for(const mode of process.argv.slice(4)){
   let start,load,proc,gpu='';
   async function monitor(page,begin){
    const {processInfo}=await cdp.send('SystemInfo.getProcessInfo');
    const cpu=processInfo.reduce((s,p)=>s+p.cpuTime,0),now=performance.now();
    if(begin){
     start={cpu,now};
     proc=require('node:child_process').spawn('nvidia-smi',['--query-gpu=utilization.gpu','--format=csv,noheader,nounits','-lms','500'],{windowsHide:true});
     proc.stdout.on('data',chunk=>gpu+=chunk);
     proc.on('error',()=>{});
    }else{
     proc.kill();
     const readings=gpu.trim().split(/\s+/).map(Number);
     load=[100000*(cpu-start.cpu)/(now-start.now),gpu?readings.reduce((a,b)=>a+b)/readings.length:null,await page.evaluate(()=>performance.memory.usedJSHeapSize/1048576)];
    }
   }
   let rows;
   try{rows=await run(browser,mode,monitor);}finally{if(proc&&!proc.killed)proc.kill();}
   require('node:fs').appendFileSync(process.argv[3],JSON.stringify({mode,rows,load})+'\n');
  }
 }finally{await browser.close();server.close();}
}
main();
