// PC の空き（メモリ・CPU・GPU・C ドライブ）を一定間隔で測る。NVIDIA の GPU がなければ GPU の値は null。
const fs=require('fs'),os=require('os'),{spawn,execFileSync}=require('child_process');
const gb=bytes=>+(bytes/2**30).toFixed(1);
const cpuTotals=()=>os.cpus().reduce((sum,{times})=>({idle:sum.idle+times.idle,all:sum.all+Object.values(times).reduce((a,b)=>a+b,0)}),{idle:0,all:0});
function watchGpu(seconds){
 const state={gpuFreePct:null,gpuDecFreePct:null,gpuMemFreeGB:null};
 let total;
 try{total=+execFileSync('nvidia-smi',['--query-gpu=memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true}).split('\n')[0];}
 catch{return {state,stop(){}};}
 const child=spawn('nvidia-smi',['dmon','-i','0','-s','um','-d',String(seconds)],{stdio:['ignore','pipe','ignore'],windowsHide:true});
 let names=null,rest='';
 child.on('error',()=>{});process.once('exit',()=>child.kill());
 child.stdout.on('data',chunk=>{
  const lines=(rest+chunk).split(/\r?\n/);rest=lines.pop();
  for(const line of lines){
   const cells=line.replace('#','').trim().split(/\s+/);
   if(line.startsWith('#')){if(cells.includes('sm'))names=cells;continue;}
   if(!names||cells.length<names.length)continue;
   const value=name=>+cells[names.indexOf(name)];
   state.gpuFreePct=100-value('sm');state.gpuDecFreePct=100-value('dec');state.gpuMemFreeGB=+((total-value('fb'))/1024).toFixed(1);
  }
 });
 return {state,stop(){child.kill();}};
}
exports.start=(onSample,seconds=2)=>{
 const gpu=watchGpu(seconds);let last=cpuTotals();
 const timer=setInterval(()=>{
  const now=cpuTotals(),all=now.all-last.all,cpuFreePct=all?Math.round(100*(now.idle-last.idle)/all):null;last=now;
  const disk=fs.statfsSync('C:/');
  onSample({memFreeGB:gb(os.freemem()),cpuFreePct,...gpu.state,cDriveFreeGB:gb(disk.bavail*disk.bsize)});
 },seconds*1000);
 timer.unref();
 return {stop(){clearInterval(timer);gpu.stop();}};
};
