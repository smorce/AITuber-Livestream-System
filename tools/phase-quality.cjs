// 同じ表示時刻でシェーダーの計算を再現し、フレーム列と輪郭を比べる。
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const src=fs.readFileSync('web/avatar-player.js','utf8');
const phase=require('node:vm').runInNewContext('('+src.slice(src.indexOf('function bodyPhase('),src.indexOf('function phaseRenderer('))+')');
const stock='avatar/rose/videos';
const graph=require('../avatar/rose/videos/videos.json');
const mean=a=>a.reduce((x,y)=>x+y,0)/a.length;
const n=480*480*3;
function decode(file,start,end){
 const b=execFileSync('ffmpeg',['-loglevel','error','-threads','2','-i',file,'-vf','trim=start_frame='+start+':end_frame='+end+',scale=480:480:flags=area,format=rgb24','-fps_mode','passthrough','-f','rawvideo','-'],{maxBuffer:n*(end-start+1)});
 return i=>b.subarray((i-start)*n,(i-start+1)*n);
}
function smooth(x){
 const f=Math.max(0,Math.min(1,x));
 return f*f*(3-2*f);
}
function mix(a,b,w,pose){
 if(!w)return b;
 const out=Buffer.allocUnsafe(n);
 for(let j=0;j<n;j+=3){
  const d=Math.max(Math.abs(a[j]-b[j]),Math.abs(a[j+1]-b[j+1]),Math.abs(a[j+2]-b[j+2]))/255;
  const x=(j/3)%480+.5,y=Math.floor(j/1440)+.5;
  const f=pose?w*(1-smooth((d-.08)/.18))*smooth((Math.hypot(x-pose[0],y-pose[1])-54)/24):w;
  for(let c=j;c<j+3;c++)out[c]=Math.round(b[c]+f*(a[c]-b[c]));
 }
 return out;
}
function gray(b){
 const out=new Float32Array(14400);
 for(let j=0;j<n;j+=3)out[Math.floor(j/5760)*120+Math.floor(j%1440/12)]+=(.299*b[j]+.587*b[j+1]+.114*b[j+2])/16;
 return out;
}
function metrics(frame,clip,mode,hz,offset=0){
 let last,p;
 const m=[];
 for(let k=0;k<=3*hz;k++){
  const i=100+Math.floor(k*96/hz+offset),a=frame(p?.i??i),b=frame(i);
  // 実装は同じPTSなら再描画しない。高リフレッシュ時も前回の合成結果を保持する。
  if(i===p?.i){m.push(0);continue;}
  p=phase(p,null,clip,i,k*1000/hz,1);
  const g=gray(mix(a,b,mode==='plain'?0:p.weight,mode==='phase'?clip.frames[i]:null));
  if(last)m.push(g.reduce((s,x,j)=>s+Math.abs(x-last[j]),0)/g.length);
  last=g;
 }
 const avg=mean(m);
 console.log(hz,mode,offset,avg,Math.sqrt(mean(m.map(x=>(x-avg)**2)))/avg,mean(m.slice(1).map((x,i)=>Math.abs(x-m[i])))/avg);
}
function detail(file,k,x,y,name){
 const clip=graph.clips.find(c=>c.file===file),frame=decode(path.join(stock,file),k-1,k+2);
 const b=frame(k+1),a=frame(k),v=frame(k-1);
 const images=[a,mix(a,b,.5),mix(a,b,.5,clip.frames[k+1]),mix(v,b,.4,clip.frames[k+1]),b];
 function cropRegion(image){
  const crop=Buffer.alloc(108*108*3);
  for(let j=0;j<108;j++)image.copy(crop,j*324,((y+j)*480+x)*3,((y+j)*480+x)*3+324);
  return crop;
 }
 const crops=images.map(cropRegion);
 function energy(c){
  let sum=0;
  for(let j=3;j<c.length;j+=3)if(j%324)sum+=(.299*(c[j]-c[j-3])+.587*(c[j+1]-c[j-2])+.114*(c[j+2]-c[j-1]))**2;
  return sum;
 }
 // 過去だけに暗線がある画素に残る暗さ。0なら過去の線は残らない。
 const trace=c=>{
  let before=0,after=0;
  for(let j=1;j<c.length;j+=3){
   const delta=crops[4][j]-crops[0][j];
   if(delta>=40){before+=delta;after+=crops[4][j]-c[j];}
  }
  return before?after/before:null;
 };
 console.log(name,'edge relative to current',crops.map(c=>energy(c)/energy(crops[4])),'trace',trace(crops[1]),trace(crops[2]));
 const original=decode(path.join(process.argv[2],file),k+1,k+2)(k+1);
 console.log(name,'original edge relative to current',energy(cropRegion(original))/energy(crops[4]));
 execFileSync('ffmpeg',['-loglevel','error','-n','-f','rawvideo','-pix_fmt','rgb24','-s','108x108','-i','-','-vf','tile=5x1,scale=iw*2:ih*2:flags=neighbor','-frames:v','1',path.join(process.argv[3],name+'.png')],{input:Buffer.concat(crops)});
}
const file='待機→待機_話す1.mp4',clip=graph.clips.find(c=>c.file===file);
detail(file,311,348,150,'hair');
detail('待機→手を振る.mp4',71,370,238,'hand');
console.log('original');
const original=decode(path.join(process.argv[2],file),100,389);
for(const offset of [.01,.21,.41,.61,.81])metrics(original,clip,'plain',60,offset);
const frame=decode(path.join(stock,file),100,389);
for(const mode of ['plain','mix','phase']){
 for(const offset of [.01,.21,.41,.61,.81])metrics(frame,clip,mode,60,offset);
 metrics(frame,clip,mode,165);
}
