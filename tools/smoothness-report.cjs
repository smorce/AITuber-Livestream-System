// 計測ログを同じ時計・同じ区間で集計する。
const fs=require('node:fs'),path=require('node:path');
const {sample,steps}=require('./smoothness.cjs');
const clip='待機→待機_話す1.mp4';
const mean=a=>a.reduce((s,x)=>s+x,0)/a.length;
const pct=(a,p)=>a.slice().sort((a,b)=>a-b)[Math.floor((a.length-1)*p)];
const diff=a=>a.slice(1).map((v,i)=>v-a[i]);
const cv=a=>Math.sqrt(mean(a.map(x=>(x-mean(a))**2)))/mean(a);
const cache={};
function decode(dir){
 return cache[dir]??=require('node:child_process').execFileSync('ffmpeg',['-loglevel','error','-threads','2','-i',path.join(dir,clip),'-vf','scale=120:120:flags=area,format=gray','-fps_mode','passthrough','-f','rawvideo','-'],{maxBuffer:12e6});
}
function motion(buf,indices){
 const size=120*120;
 function pixels(x){
  const off=Math.floor(x)*size,f=x%1;
  return Float32Array.from(buf.subarray(off,off+size),(v,j)=>v*(1-f)+buf[off+size+j]*f);
 }
 let prev=pixels(indices[0]);
 const a=indices.slice(1).map(x=>{
  const next=pixels(x);
  let d=0;
  for(let j=0;j<size;j++)d+=Math.abs(next[j]-prev[j]);
  prev=next;
  return d/size;
 });
 return [mean(a),cv(a),mean(diff(a).map(Math.abs))/mean(a)];
}
const stock='avatar/rose/videos';
for(const hz of [60,165]){
 const ids=Array.from({length:hz*3+1},(_,i)=>100+i*96/hz);
 console.log(hz,'floor/blend',motion(decode(stock),ids.map(Math.floor)),motion(decode(stock),ids));
}
console.log('mode ticks steps duplicate% jump% max p95 gaps rateMin rateMax seeks holds cuts ptsMismatch% rawDuplicate% MAD CV roughness');
for(const {mode,rows} of fs.readFileSync(process.argv[3],'utf8').trim().split('\n').map(JSON.parse)){
 const g=mode.endsWith('G')||mode.includes('Load');
 if(mode.startsWith('tv')){
  const {stalls,corrections}=rows.at(-1),ms=rows.map(r=>r.ms);
  console.log(mode,'render mean,p95,p99 ms, stalls, corrections',+mean(ms).toFixed(3),+pct(ms,.95).toFixed(2),+pct(ms,.99).toFixed(2),stalls,corrections);
 }
 const start=g?0:rows.findIndex(r=>r.i>=100);
 const end=rows.findIndex((r,j)=>j>start&&(r.i>390||r.i<90));
 const a=g?rows.filter(r=>r.pos<(mode.endsWith('G')?8:74)):rows.slice(start,end<0?undefined:end);
 const dt=diff(a.map(x=>x.t));
 const rates=a.map(x=>x.rate),lags=a.filter(x=>x.media!=null).map(x=>Math.abs(x.i-Math.round(96*x.media)));
 const b=sample(a,60,.5),d=steps(b),raw=steps(a);
 const f=x=>100*x.filter(n=>n===0).length/x.length;
 if(mode==='tvPair'||mode==='tvPassive'){
  const stale=a.filter((x,i)=>i&&x.i===a[i-1].i);
  console.log('held, advanced, same pose time, live duplicates',stale.length,stale.filter(x=>x.live>x.i).length,a.filter((x,i)=>i&&x.i===a[i-1].i&&x.shown===a[i-1].shown).length,f(steps(a.map(x=>({...x,i:x.live})))));
 }
 if(mode==='tv')console.log('callback minus expected ms (per render, cached)',pct(rows.map(x=>x.lag),.5));
 const excess=d.filter(n=>n>=3);
 console.log(mode,[a.length,d.length,f(d),100*excess.length/d.length,Math.max(...d),pct(dt,.95),dt.filter(x=>x>25).length,Math.min(...rates),Math.max(...rates),a.at(-1).seeks||0,a.filter(x=>x.hold).length,b.length-1-d.length,lags.length?100-f(lags):NaN,f(raw),...(g?[]:motion(decode(mode==='src'?process.argv[2]:stock),b.map(x=>mode==="tvBlend"?x.shown*96:x.i)))].map(x=>Number.isFinite(x)?+x.toFixed(3):'-').join(' '));
}
