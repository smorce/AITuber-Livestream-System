// 指先と髪先の動きが大きい隣接2枚と、その中間を左右に並べて比較する。
const {execFileSync}=require('node:child_process');
const path=require('node:path');
for(const [label,file,x,y,first,last] of [
 ['hair','待機→待機_話す1',348,150,100,390],
 ['hand','待機→手を振る',370,238,48,96]
]){
 const w=108,h=108,n=w*h;
 const buf=execFileSync('ffmpeg',['-loglevel','error','-i','avatar/rose/videos/'+file+'.mp4','-vf',
  'trim=start_frame='+first+':end_frame='+(last+1)+',crop='+[w,h,x,y].join(':')+',format=gray','-fps_mode','passthrough','-f','rawvideo','-'],{maxBuffer:5e6});
 const frame=i=>buf.subarray((i-first)*n,(i-first+1)*n);
 let peak=-1,k;
 for(let i=first;i<last;i++){
  const b=frame(i+1),d=frame(i).reduce((s,v,j)=>s+Math.abs(v-b[j]),0);
  if(d>peak){peak=d;k=i;}
 }
 const a=frame(k),b=frame(k+1),mix=a.map((v,j)=>Math.round((v+b[j])/2));
 // 水平方向の輝度勾配の二乗和。平均より弱まった割合を見る。
 const energy=p=>p.reduce((s,v,j)=>j%w?s+(v-p[j-1])**2:s,0);
 console.log(label,k,peak/n,1-2*energy(mix)/(energy(a)+energy(b)));
 execFileSync('ffmpeg',['-loglevel','error','-n','-f','rawvideo','-pix_fmt','gray','-s',w+'x'+h,'-i','-','-vf','tile=3x1,scale=iw*3:ih*3:flags=neighbor','-frames:v','1',path.join(process.argv[2],label+'.png')],{input:Buffer.concat([a,mix,b])});
}
