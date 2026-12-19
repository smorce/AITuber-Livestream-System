// Chromeから読み戻した合成前の体を、60Hzで前の絵を保持して評価する。
const {sample,steps}=require('./smoothness.cjs');
const mean=a=>a.reduce((s,x)=>s+x,0)/a.length;
for(const {mode,rows,load} of require('node:fs').readFileSync(process.argv[2],'utf8').trim().split('\n').map(JSON.parse)){
 const start=rows.findIndex(r=>r.i>=100),end=rows.findIndex((r,j)=>j>start&&(r.i>390||r.i<90));
 const a=mode.endsWith('Load')?rows:mode.endsWith('G')?rows.filter(x=>x.pos<8):rows.slice(start,end<0?undefined:end);
 const b=sample(a,60,.5),d=steps(b);
 const mad=b.slice(1).map((r,i)=>r===b[i]?0:r.mad);
 const m=mean(mad),cv=Math.sqrt(mean(mad.map(x=>(x-m)**2)))/m;
 const rough=mean(mad.slice(1).map((x,i)=>Math.abs(x-mad[i])))/m;
 const ms=rows.map(r=>r.ms).sort((x,y)=>x-y);
 const last=rows.at(-1);
 if(mode.endsWith('Rec')){
  const file=process.argv[2]+'.'+mode+'.webm';
  const {execFileSync}=require('node:child_process');
  const times=execFileSync('ffprobe',['-v','error','-show_entries','frame=pts_time','-of','csv=p=0',file],{encoding:'utf8'}).trim().split(/\s+/).map(Number);
  const gaps=times.slice(1).map((t,i)=>1000*(t-times[i]));
  // 収録後の表示時刻で60Hz化。最初の0.5秒を除き、CRTと口を含む出力全体を比較する。
  const pixels=execFileSync('ffmpeg',['-v','error','-i',file,'-vf','fps=60,trim=start_frame=30:end_frame=168,scale=120:96:flags=area,format=gray','-f','rawvideo','-'],{maxBuffer:3e6});
  const size=120*96,delta=[];
  for(let i=size;i+size<=pixels.length;i+=size){
   let sum=0;
   for(let j=i;j<i+size;j++)sum+=Math.abs(pixels[j]-pixels[j-size]);
   delta.push(sum/size);
  }
  const avg=mean(delta);
  console.log('recording',mode,times.length,Math.max(...gaps),gaps.filter(x=>x>25).length,avg,Math.sqrt(mean(delta.map(x=>(x-avg)**2)))/avg,mean(delta.slice(1).map((x,i)=>Math.abs(x-delta[i])))/avg);
 }
 console.log(mode,[d.length,...[x=>x===0,x=>x>=3].map(f=>100*d.filter(f).length/d.length),m,cv,rough,mean(ms),ms[Math.floor(ms.length*.95)],a.filter(x=>x.weight>0).length,Math.max(...a.map(x=>x.offset)),last.stalls,last.corrections,last.seeks,...(load||[])].map(x=>Number.isFinite(x)?+x.toFixed(3):'-').join(' '));
}
