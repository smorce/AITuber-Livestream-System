(function(root){
 'use strict';
 // 静止画アバターの時刻計算（realtime_anime_avatar_spec.md 6.2・6.3）。描画やWeb Audioには依存しない。
 const MOUTH_RATE=12,GESTURE_LEAD=.2,GESTURE_HOLD=.6;
 const THRESHOLDS={half:-42,open:-24};
 // 先頭からの区間長(秒)。まばたきは各区間の終わりに約120ms。
 const BLINK_GAPS=[3.2,4.6,2.6,5.4,3.9,2.9,4.9];
 const BLINK_CLOSED=.12;

 function mouthLevels(channels,sampleRate,thresholds=THRESHOLDS){
   const length=channels[0]?.length||0,levels=[];
   for(let i=0;;i++){
     const start=Math.round(i*sampleRate/MOUTH_RATE);
     if(start>=length)break;
     const end=Math.min(length,Math.round((i+1)*sampleRate/MOUTH_RATE));
     let sum=0;
     for(const data of channels)for(let j=start;j<end;j++)sum+=data[j]*data[j];
     const rms=Math.sqrt(sum/((end-start)*channels.length));
     const db=rms>0?20*Math.log10(rms):-Infinity;
     levels.push(db>=thresholds.open?'open':db>=thresholds.half?'half':'closed');
   }
   return levels;
 }
 function mouthAt(levels,position){
   if(!(position>=0))return 'closed';
   return levels[Math.floor(position*MOUTH_RATE)]||'closed';
 }
 // 母音の口：1/24秒ごとに、声のスペクトルの形（LPCの包絡）を母音の手本と比べて あ・い・う・え・お を選ぶ。
 // 手本は読み上げの声（Speech.cpp・基準音声）で伸ばした母音から作った、250〜4000Hzの20帯の包絡（平均を引いたdB）。
 const SHAPE_RATE=24,LPC_ORDER=10;
 const VOWEL_BANDS=Array.from({length:20},(_,i)=>250*Math.pow(16,i/19));
 const VOWELS={
   a:[-9.1,-8.9,-8.6,-8.2,-7.7,-6.9,-5.8,-4.3,-2,1.7,8.6,26.9,13.7,21.3,4,-4.8,-9.1,-9.7,-4.8,13.7],
   i:[1.7,2.2,2.7,3.3,3.7,3.5,2.3,.3,-2,-4.2,-6.3,-7.9,-9.1,-9.7,-9.4,-8,-4.9,1,12.9,27.8],
   u:[7.8,9.3,11.7,14.1,11.7,8.4,4.7,1.3,-1.5,-3.7,-5.3,-6,-5.1,-1.3,2.4,-8.4,-13.5,-15.1,-12.4,1],
   e:[-7.7,-7.3,-6.8,-6.1,-5.1,-3.6,-1.3,2.9,10.3,4.2,-2.1,-5.8,-8.1,-9,-8.4,-5.6,1.2,24,11.5,22.8],
   o:[-8.2,-7.9,-7.4,-6.8,-5.9,-4.6,-2.7,.1,4.9,17.3,15.4,9.9,18.6,5.1,-4.8,-9.8,-11.8,-10.5,-4.2,13.3],
 };
 function envelope(segment,sampleRate){
   // 約11kHzに間引き、高域を強調して窓を掛け、自己相関からLPC係数を求める（Levinson-Durbin）。
   const step=Math.max(1,Math.round(sampleRate/11025)),rate=sampleRate/step,n=Math.floor(segment.length/step),y=new Float64Array(n);
   for(let i=0;i<n;i++){let s=0;for(let j=0;j<step;j++)s+=segment[i*step+j];y[i]=s/step;}
   for(let i=n-1;i>0;i--)y[i]-=.63*y[i-1];
   for(let i=0;i<n;i++)y[i]*=.54-.46*Math.cos(2*Math.PI*i/(n-1));
   const R=new Float64Array(LPC_ORDER+1);
   for(let k=0;k<=LPC_ORDER;k++){let s=0;for(let i=k;i<n;i++)s+=y[i]*y[i-k];R[k]=s;}
   R[0]*=1.001;
   let a=new Float64Array(LPC_ORDER+1),err=R[0];a[0]=1;
   for(let i=1;i<=LPC_ORDER;i++){
     let acc=R[i];for(let j=1;j<i;j++)acc+=a[j]*R[i-j];
     const k=-acc/err,next=a.slice();
     for(let j=1;j<i;j++)next[j]=a[j]+k*a[i-j];
     next[i]=k;a=next;err*=1-k*k;
   }
   const env=VOWEL_BANDS.map(hz=>{
     const w=2*Math.PI*hz/rate;let re=0,im=0;
     for(let k=0;k<=LPC_ORDER;k++){re+=a[k]*Math.cos(w*k);im-=a[k]*Math.sin(w*k);}
     return -10*Math.log10(re*re+im*im);
   });
   const mean=env.reduce((s,x)=>s+x,0)/env.length;
   return env.map(x=>x-mean);
 }
 function vowelOf(segment,sampleRate){
   const env=envelope(segment,sampleRate);
   let best='a',dist=Infinity;
   for(const [vowel,ref] of Object.entries(VOWELS)){
     const d=env.reduce((s,x,i)=>s+(x-ref[i])**2,0);
     if(d<dist){dist=d;best=vowel;}
   }
   return best;
 }
 // 1コマだけの母音は隣の母音で埋める（前を優先。先頭は次）。閉じた口と半分の口は1コマでも残す（パクパクの切れ目）。
 const SHUT=new Set(['closed','half']);
 function smoothShapes(shapes){
   const out=shapes.slice();
   for(let i=0;i<out.length;i++){
     if(SHUT.has(out[i]))continue;
     const prev=i>0?out[i-1]:null,next=i+1<out.length?shapes[i+1]:null;
     if(prev===out[i]||next===out[i])continue;
     const fill=prev&&!SHUT.has(prev)?prev:next&&!SHUT.has(next)?next:null;
     if(fill)out[i]=fill;
   }
   return out;
 }
 // 1コマごとの口の開き（open・half・closed）。
 // 閉じる：無音、近く（前後 MOUTH_PEAK_SPAN コマ）の山より MOUTH_DIP dB 以上静か、前後のコマより MOUTH_SHUT dB 以上低い深い谷。
 // 半分：前後のコマより MOUTH_VALLEY dB 以上低い浅い谷（実際の話し方でも、音の間で口は閉じきらない）。
 // 声が続いても開きっぱなしにしない：MOUTH_OPEN_MAX コマを超えて開くときは、2コマ目より後で
 // MOUTH_OPEN_MAX コマ目までのうち、いちばん声の小さいコマ（音の切れ目）を半分にする（音と口のリズムを合わせる）。
 // 2コマ以上開いた口が閉じるときは、その前の1コマを半分にして、ゆっくり閉じて見せる。
 const MOUTH_DIP=25,MOUTH_SHUT=12,MOUTH_VALLEY=5,MOUTH_OPEN_MAX=4,MOUTH_PEAK_SPAN=6;
 function mouthOpenings(db,threshold){
   const state=db.map((d,i)=>{
     const peak=Math.max(...db.slice(Math.max(0,i-MOUTH_PEAK_SPAN),i+MOUTH_PEAK_SPAN+1));
     const depth=i>0&&i+1<db.length?Math.min(db[i-1],db[i+1])-d:0;
     if(d<threshold||d<peak-MOUTH_DIP||depth>=MOUTH_SHUT)return 'closed';
     return depth>=MOUTH_VALLEY?'half':'open';
   });
   for(let i=0;i<state.length;){
     if(state[i]!=='open'){i++;continue;}
     let j=i;while(j<state.length&&state[j]==='open')j++;
     for(let a=i;j-a>MOUTH_OPEN_MAX;){
       let quiet=-1;
       for(let k=a+2;k<=Math.min(j-2,a+MOUTH_OPEN_MAX);k++)if(quiet<0||db[k]<db[quiet])quiet=k;
       state[quiet]='half';a=quiet+1;
     }
     i=j;
   }
   for(let i=2;i<state.length;i++)if(state[i]==='closed'&&state[i-1]==='open'&&state[i-2]==='open')state[i-1]='half';
   return state;
 }
 // 小さい口（い・え・う）は開き方が小さく、細かく開け閉めすると震えて見える。
 // 小さい口の後の半分は、その小さい口のままにする。小さい口に挟まれた1コマだけの閉じは、前後の小さい口がどちらも2コマ以上続くときだけ残す。
 // 小さい口どうしの形の切り替えは、3コマ以上続くときだけにする。
 // 1コマだけ開く口は、後ろの閉じた口が2コマ以上続くなら2コマに伸ばす（一瞬だけ開く口も震えに見える）。
 const SMALL_MOUTHS=new Set(['i','e','u']);
 function settleSmallMouths(shapes){
   const out=shapes.slice();
   for(let i=1;i<out.length;i++){
     const prev=out[i-1];
     if(!SMALL_MOUTHS.has(prev))continue;
     if(out[i]==='half'){out[i]=prev;continue;}
     if(out[i]!=='closed'||!SMALL_MOUTHS.has(shapes[i+1]))continue;
     // 1コマだけの閉じは、前後の小さい口がどちらも2コマ以上続くときだけ残す。
     const left=i>=2&&out[i-2]===prev,right=SMALL_MOUTHS.has(shapes[i+2])||shapes[i+2]==='half';
     if(!(left&&right))out[i]=prev;
   }
   // 小さい口どうしの切り替えは、新しい形が3コマ以上続くときだけ。
   for(let i=1;i<out.length;i++){
     if(!SMALL_MOUTHS.has(out[i])||!SMALL_MOUTHS.has(out[i-1])||out[i]===out[i-1])continue;
     let j=i;while(j<out.length&&out[j]===out[i])j++;
     if(j-i<3)out.fill(out[i-1],i,j);
   }
   for(let i=1;i+2<out.length;i++){
     if(SHUT.has(out[i])||out[i-1]===out[i]||out[i+1]!=='closed'||out[i+2]!=='closed')continue;
     out[i+1]=out[i];i++;
   }
   return out;
 }
 function mouthShapes(channels,sampleRate,threshold=THRESHOLDS.half){
   const length=channels[0]?.length||0,mono=new Float32Array(length),db=[];
   for(const data of channels)for(let i=0;i<length;i++)mono[i]+=data[i]/channels.length;
   const frame=sampleRate/SHAPE_RATE,span=Math.round(sampleRate*.04);
   for(let i=0;i*frame<length;i++){
     const start=Math.round(i*frame),end=Math.min(length,Math.round((i+1)*frame));
     let sum=0;for(let j=start;j<end;j++)sum+=mono[j]*mono[j];
     db.push(end>start&&sum>0?10*Math.log10(sum/(end-start)):-Infinity);
   }
   // 開いたコマの母音は、コマの真ん中 40ms で判定する。
   const shapes=mouthOpenings(db,threshold).map((state,i)=>{
     if(state!=='open')return state;
     const start=Math.max(0,Math.round((i+.5)*frame-span/2)),segment=mono.subarray(start,Math.min(length,start+span));
     return segment.length>=span/2?vowelOf(segment,sampleRate):'closed';
   });
   return settleSmallMouths(smoothShapes(shapes));
 }
 // 口の形が変わったコマの始めの MOUTH_FADE 秒は、前の口と重ねる（絵の差し替えで口が跳ばないように）。
 const MOUTH_FADE=.015;
 // 口は音より MOUTH_LEAD 秒早く出す。画面の表示は音より少し（1〜2フレーム）遅れて届き、音が先に聞こえるずれは目立つため。
 const MOUTH_LEAD=1/SHAPE_RATE;
 function mouthMixAt(shapes,position){
   const mouth=shapeAt(shapes,position);
   if(!(position>=0))return {mouth,previous:mouth,mix:1};
   const i=Math.floor(position*SHAPE_RATE),previous=i>0?shapes[i-1]||'closed':'closed';
   const mix=ease((position-i/SHAPE_RATE)/MOUTH_FADE);
   return previous===mouth||mix>=1?{mouth,previous:mouth,mix:1}:{mouth,previous,mix};
 }
 function shapeAt(shapes,position){
   if(!(position>=0))return 'closed';
   return shapes[Math.floor(position*SHAPE_RATE)]||'closed';
 }
 function gestureLead(gestures){
   return gestures.reduce((lead,g)=>Math.max(lead,GESTURE_LEAD-g.anchor),0);
 }
 // gesturesは本文順。後から始まった身ぶりを優先し、その保持時間が過ぎたら通常姿勢に戻る。
 function poseAt(gestures,position,duration){
   if(position>=duration)return 'neutral';
   let current=null;
   for(const g of gestures){
     const start=g.anchor-GESTURE_LEAD;
     if(start<=position&&(!current||start>current.start))current={start,gesture:g.gesture};
   }
   return current&&position<current.start+GESTURE_HOLD?current.gesture:'neutral';
 }
 function blinkAt(t){
   const cycle=BLINK_GAPS.reduce((a,b)=>a+b,0);
   let rest=((t%cycle)+cycle)%cycle;
   for(const gap of BLINK_GAPS){
     if(rest<gap)return rest>=gap-BLINK_CLOSED;
     rest-=gap;
   }
   return false;
 }
 // まばたきの目の状態。閉じる前後40msは半目。
 const BLINK_HALF=.04;
 function eyesAt(t){
   if(blinkAt(t))return 'closed';
   return blinkAt(t+BLINK_HALF)||blinkAt(t-BLINK_HALF)?'half':'open';
 }

 // 絵の切り替え予定（timeline）は {name, start} の並び。先頭は start が -Infinity。
 // nameがnullの腕は「身ぶりなし」。前後の絵は LAYER_FADE 秒かけて重ねる。
 const LAYER_FADE=.15;
 // 重ね合わせの進み方：始めと終わりをゆっくりにする（smoothstep）。
 function ease(x){
   x=Math.min(1,Math.max(0,x));
   return x*x*(3-2*x);
 }
 function timelineAt(timeline,position){
   let i=0;
   while(i+1<timeline.length&&timeline[i+1].start<=position)i++;
   const entry=timeline[i];
   const mix=i===0?1:ease((position-entry.start)/LAYER_FADE);
   return {name:entry.name,previous:mix<1?timeline[i-1].name:entry.name,mix};
 }
 // 同じ時刻の項目は後のものを残し、同じ名前が続く項目はまとめる。
 function tidy(entries){
   const out=[];
   for(const e of entries){
     if(out.length&&e.start<=out.at(-1).start)out.pop();
     if(!out.length||out.at(-1).name!==e.name)out.push({name:e.name,start:e.start});
   }
   return out;
 }
 // 話のまとまり：口が閉じた区間が PAUSE 秒以上続いたところで区切る。
 const PAUSE=.25;
 function phrases(levels){
   const out=[],step=1/MOUTH_RATE,gap=Math.round(PAUSE*MOUTH_RATE);
   let start=null,silent=0;
   levels.forEach((level,i)=>{
     if(level==='closed'){silent++;if(start!==null&&silent===gap){out.push({start,end:(i-gap+1)*step});start=null;}return;}
     if(start===null)start=i*step;
     silent=0;
   });
   if(start!==null)out.push({start,end:(levels.length-silent)*step});
   return out;
 }

 // 姿勢の予定：話の区切り（2つ目のまとまりから）とタグの位置で姿勢を選び、次の切り替えまで続ける。
 // poses[名前]={in:動き始めのコマ, b:保持中の小さな変化のコマ}、tags[タグ]=候補の姿勢、calm=タグのない区切りの候補。
 // タグの姿勢は対象語の GESTURE_LEAD 秒前に動き始めのコマから入る。区切りの直前（CUE_MERGE 秒以内）のタグは区切りを置き換える。
 // 話し終わりは音声の終わりまでに正面（neutral）へ戻る。seedで発話ごとに選び方を変える。
 const IN_SECONDS=LAYER_FADE,PHRASE_LEAD=.15,CUE_MERGE=.5,HOLD_SWITCH=1.2,END_LEAD=.05;
 function poseTimeline(levels,duration,{poses,tags={},calm=['neutral'],cues=[],seed=0}){
   const all=phrases(levels);
   if(!all.length)return [{name:'neutral',start:-Infinity}];
   const valid=cues.filter(c=>(tags[c.gesture]||[]).some(n=>poses[n]));
   const points=valid.map(c=>({t:c.anchor-GESTURE_LEAD,tag:c.gesture}));
   for(const p of all.slice(1)){
     const t=p.start-PHRASE_LEAD;
     if(!points.some(q=>q.tag&&Math.abs(q.t-t)<CUE_MERGE))points.push({t});
   }
   points.sort((a,b)=>a.t-b.t);
   const last=all.at(-1),end=Math.min(duration-IN_SECONDS-END_LEAD,last.end+.1);
   const used={},entries=[{name:'neutral',start:-Infinity}];
   let current='neutral',index=0;
   const hold=(name,from,to)=>{
     // 長く続く間は、完成形と小さな変化のコマを HOLD_SWITCH 秒ごとに入れ替える。
     const b=poses[name].b;
     for(let t=from+HOLD_SWITCH,i=1;b&&poses[b]&&t<to-.3;t+=HOLD_SWITCH,i++)entries.push({name:i%2?b:name,start:t});
   };
   points.filter(p=>p.t<end).forEach((p,i,list)=>{
     let name;
     if(p.tag){
       const options=tags[p.tag].filter(n=>poses[n]);
       name=options[(used[p.tag]=(used[p.tag]??-1)+1)%options.length];
     }else{
       const options=calm.filter(n=>poses[n]&&n!==current);
       if(!options.length)return;
       name=options[(seed+7*index++)%options.length];
     }
     let start=p.t;
     // 中割のある姿勢から離れるときは、その中割を1コマ前に挟む（次の姿勢の中割へつなぐ）。
     const away=poses[current]?.in;
     if(name!==current&&away&&poses[away])entries.push({name:away,start:start-IN_SECONDS});
     const enter=poses[name].in;
     if(enter&&poses[enter]&&name!==current){entries.push({name:enter,start});start+=IN_SECONDS;}
     entries.push({name,start});
     hold(name,start,list[i+1]?.t??end);
     current=name;
   });
   const leave=poses[current]?.in;
   if(leave&&poses[leave])entries.push({name:leave,start:end},{name:'neutral',start:end+IN_SECONDS});
   else entries.push({name:'neutral',start:end});
   return tidy(entries);
 }

 // 目線：話し始めの GAZE_START 秒と終わりの GAZE_END 秒はカメラを見る。話の区切り（GAZE_PAUSE 秒以上の無音）では
 // 区切りの間だけ目線を外し、長く話している間は GAZE_EVERY 秒ほどおきに短く外す。seedで発話ごとに向きと間隔を変える。
 const GAZE_START=1,GAZE_END=.5,GAZE_PAUSE=.4,GAZE_EVERY=[3,6],GAZE_DIRS=['down','left','down','right'];
 function random(seed,i){
   const x=Math.sin(seed*12.9898+i*78.233)*43758.5453;
   return x-Math.floor(x);
 }
 function gazeTimeline(levels,duration,seed=0){
   const out=[],talk=phrases(levels),last=duration-GAZE_END;
   let k=0;
   const add=(start,end)=>{
     end=Math.min(end,start+1,last);
     if(start>=GAZE_START&&end-start>=.3)out.push({dir:GAZE_DIRS[(seed+k++)%GAZE_DIRS.length],start,end});
   };
   talk.forEach((p,i)=>{
     // 区切りの間：無音に入ってすぐ外し、次の声の少し前に戻す
     const next=talk[i+1];
     if(next&&next.start-p.end>=GAZE_PAUSE)add(p.end+.05,next.start-.1);
     // 長いまとまりの途中
     let t=Math.max(p.start,GAZE_START)+GAZE_EVERY[0]+random(seed,i)*(GAZE_EVERY[1]-GAZE_EVERY[0]);
     for(let j=0;t+.5<Math.min(p.end,last);j++){
       const len=.4+random(seed,100+i*10+j)*.4;
       add(t,t+len);
       t+=len+GAZE_EVERY[0]+random(seed,200+i*10+j)*(GAZE_EVERY[1]-GAZE_EVERY[0]);
     }
   });
   return out.sort((a,b)=>a.start-b.start);
 }
 function gazeAt(gaze,position){
   return gaze.find(g=>g.start<=position&&position<g.end)?.dir??'camera';
 }

 // 呼吸：絵全体を下端を中心に少しだけ拡大する倍率（1倍未満にすると端に隙間が出る）。描き直しを減らすため1000段階に丸める。
 const BREATH_PERIOD=4,BREATH_DEPTH=.006;
 function breathAt(t){
   return Math.round((1+BREATH_DEPTH*(1-Math.cos(2*Math.PI*t/BREATH_PERIOD))/2)*1000)/1000;
 }

 // 体の揺れ：下端の中央を中心にわずかに傾ける（度）。呼吸と周期をずらし、くり返しに見えにくくする。
 const SWAY_PERIOD=7.3,SWAY_DEGREES=.8,MOTION_IN=.8,MOTION_OUT=.6;
 // 呼吸と揺れの大きさ。話し始めから MOTION_IN 秒で大きくし、話し終わりの MOTION_OUT 秒前までに止める
 // （待機動画と切り替わる瞬間は動画と同じ絵にする）。
 function bodyMotion(now,position,duration){
   const amount=Math.max(0,Math.min(1,position/MOTION_IN,(duration-MOTION_OUT-position)/MOTION_OUT));
   if(!(amount>0))return {scale:1,angle:0};
   return {scale:Math.round((1+(breathAt(now)-1)*amount)*1000)/1000,
     angle:Math.round(SWAY_DEGREES*Math.sin(2*Math.PI*now/SWAY_PERIOD)*amount*100)/100};
 }

 // 待機動画との切り替えで、アバターをどれだけ重ねるか（0は動画だけ、1はアバターだけ）。fadeがなければ1。
 const FADE_SECONDS=.2;
 function avatarOpacity(fade,now){
   if(!fade)return 1;
   const t=Math.min(1,Math.max(0,(now-fade.start)/FADE_SECONDS));
   return fade.direction==='in'?t:1-t;
 }
 // 動画に重ねる口の位置（tools/mouth_track.py の frames[i]=[x,y,角度,倍率]）。コマの間はつなぐ。
 function mouthPoseAt(track,time){
   const frames=track.frames,f=Math.min(frames.length-1,Math.max(0,time*track.fps));
   const i=Math.floor(f),t=f-i,a=frames[i],b=frames[Math.min(frames.length-1,i+1)];
   const mix=k=>a[k]+(b[k]-a[k])*t;
   return {x:mix(0),y:mix(1),angle:mix(2),scale:mix(3)};
 }
 // 口の絵（幅w・高さh、中心が口の位置）を置く Canvas の setTransform の値。座標は画素の中心が整数。
 function mouthMatrix(pose,w,h){
   const r=pose.angle*Math.PI/180,c=Math.cos(r)*pose.scale,s=Math.sin(r)*pose.scale;
   const x=pose.x+.5,y=pose.y+.5;
   return [c,s,0-s,c,x-c*w/2+s*h/2,y-s*w/2-c*h/2];
 }
 // ---- キーフレーム動画 ----
 // clips[i]={from,to,duration}：キーフレーム from から to へ動く動画。
 // from から to へ、合計時間が最短の動画の並び（番号）。同じなら[]、行けなければnull。
 // 乗り継ぐと途中で関係のない姿勢を通るので、乗り継ぐたびに VIDEO_HOP 秒を足して比べ、直通を選びやすくする。
 function videoRoute(clips,from,to){
   if(from===to)return [];
   const best=new Map([[from,{time:0,route:[]}]]),done=new Set();
   for(;;){
     let at=null;
     for(const [key,v] of best)if(!done.has(key)&&(at===null||v.time<best.get(at).time))at=key;
     if(at===null)return null;
     if(at===to)return best.get(at).route;
     done.add(at);
     clips.forEach((c,i)=>{
       if(c.from!==at||c.to===at)return;
       const time=best.get(at).time+c.duration+(best.get(at).route.length?VIDEO_HOP:0);
       if(!best.has(c.to)||time<best.get(c.to).time)best.set(c.to,{time,route:[...best.get(at).route,i]});
     });
   }
 }
 const VIDEO_HOP=1.5;
 // タグはその後の言葉（次のタグまで）に付くので、次のタグ（なければ話し終わり）の VIDEO_SETTLE 秒前までに
 // 着けば出す。言葉の間が短くても、VIDEO_LATE 秒までの遅れは許す。
 const VIDEO_LATE=1;
 const lateFor=(sorted,i,duration)=>Math.max(VIDEO_LATE,(i+1<sorted.length?sorted[i+1].anchor:duration)-VIDEO_SETTLE-sorted[i].anchor);
 // 間に合わない動きは、動画をこの倍率まで速めて流す（これより速いと動きが不自然に見える）。
 const VIDEO_RATE_MAX=1.4;
 // 最初の身ぶりが間に合わないときに、話し始めを遅らせる上限（秒）。返答が遅れて見えないよう短くする。
 const VIDEO_LEAD_MAX=1;
 // 着いた身ぶりを、次へ動き出す前に少なくともこの秒数は見せる（着いてすぐ戻ると身ぶりに見えない）。
 const VIDEO_SETTLE=.5;
 const routeLength=(clips,route)=>route.reduce((sum,i)=>sum+clips[i].duration,0);
 // キーフレーム at から、タグ gesture のキーフレームへの最短の動画の並び。行けなければnull。
 function videoRouteToTag(graph,at,gesture){
   const routes=Object.entries(graph.keyframes).filter(([,tags])=>tags.includes(gesture))
     .map(([name])=>videoRoute(graph.clips,at,name)).filter(Boolean);
   return routes.length?routes.reduce((a,b)=>routeLength(graph.clips,b)<routeLength(graph.clips,a)?b:a):null;
 }
 // 最初の身ぶりを言葉に間に合わせるため、話し始めを何秒遅らせるか。遅らせても速めても間に合わない身ぶりは
 // 省かれるので、その次の身ぶりで決める。
 function videoLead(graph,cues,duration){
   const sorted=[...cues].sort((a,b)=>a.anchor-b.anchor);
   for(const [i,cue] of sorted.entries()){
     if((graph.keyframes[graph.home]||[]).includes(cue.gesture))continue;
     const route=videoRouteToTag(graph,graph.home,cue.gesture);
     if(!route)continue;
     const length=routeLength(graph.clips,route);
     if(length/VIDEO_RATE_MAX>cue.anchor+VIDEO_LEAD_MAX+lateFor(sorted,i,duration))continue;
     return Math.min(VIDEO_LEAD_MAX,Math.max(0,length-cue.anchor));
   }
   return 0;
 }
 // 1回の発話で出す動画の予定。segments[i]={clip,start,end,offset,hold,rate}：start〜end の間、動画 clip を
 // offset 秒の位置から rate 倍で流す（hold なら offset のコマで止める）。正面から始め、タグの言葉の時刻にその
 // キーフレームへ着くよう動き出し、話し終わりに正面へ着くよう戻る。間に合わなければ動画を速め、それでも
 // 間に合わない身ぶり（lateFor）は省く。着いたら VIDEO_SETTLE 秒は止まって見せる。待つ間は、今のキーフレームに戻る動画が収まれば流し、収まらなければ止める。
 function videoPlan(graph,duration,cues){
   const {clips,home,keyframes}=graph,length=route=>routeLength(clips,route);
   const segments=[];
   let t=0,at=home,last=null,loops=0;
   const push=(clip,start,end,offset,hold,rate=1)=>{
     if(end<=start)return;
     const prev=segments[segments.length-1];
     // 同じコマで止まり続けるなら、前の区間を延ばす。
     if(hold&&prev?.hold&&prev.clip===clip&&prev.offset===offset&&prev.end===start)prev.end=end;
     else segments.push({clip,start,end,offset,hold,rate});
   };
   // 止まるコマ：最後に流した動画の終わり。まだ何も流していなければ、ここから出る動画の始め。
   const rest=()=>last!==null?[last,clips[last].duration]:[clips.findIndex(c=>c.from===at),0];
   // arrive に着くための速さ（1〜VIDEO_RATE_MAX）。
   const rateFor=(route,arrive)=>Math.min(VIDEO_RATE_MAX,Math.max(1,length(route)/Math.max(arrive-t,1e-9)));
   function wait(until){
     const own=clips.map((c,i)=>i).filter(i=>clips[i].from===at&&clips[i].to===at);
     for(;;){
       const fits=own.map((_,k)=>own[(loops+k)%own.length]).find(i=>clips[i].duration<=until-t+1e-9);
       if(fits===undefined)break;
       push(fits,t,t+clips[fits].duration,0,false);t+=clips[fits].duration;last=fits;loops++;
     }
     const [clip,offset]=rest();
     push(clip,t,until,offset,true);t=Math.max(t,until);
   }
   function travel(route,arrive){
     const rate=rateFor(route,arrive);
     wait(Math.max(t,arrive-length(route)/rate));
     for(const i of route){const d=clips[i].duration/rate;push(i,t,t+d,0,false,rate);t+=d;last=i;at=clips[i].to;}
   }
   const sorted=[...cues].sort((a,b)=>a.anchor-b.anchor);
   for(const [i,cue] of sorted.entries()){
     if((keyframes[at]||[]).includes(cue.gesture))continue;
     const route=videoRouteToTag(graph,at,cue.gesture);
     if(!route)continue;
     const moving=length(route)/rateFor(route,cue.anchor);
     if(Math.max(t,cue.anchor-moving)+moving>cue.anchor+lateFor(sorted,i,duration))continue;
     travel(route,cue.anchor);
     wait(t+VIDEO_SETTLE);
   }
   const back=videoRoute(clips,at,home);
   if(back&&back.length)travel(back,duration);
   if(t<duration)wait(duration);
   return segments;
 }
 // 予定の時刻 t に出す動画と、その中の時刻・速さ。
 function videoAt(segments,t){
   const s=segments.find(s=>t<s.end)||segments[segments.length-1],rate=s.rate??1;
   return {clip:s.clip,time:s.hold?s.offset:s.offset+Math.max(0,Math.min(t,s.end)-s.start)*rate,hold:!!s.hold,rate};
 }
 // 身ぶりの絵で止めている間（hold）の呼吸と体の揺れ。絵全体を下端の中央を中心に、呼吸でわずかに大きくし、ゆっくり傾ける。
 // 止めた区間に入ってから HOLD_IN 秒で大きくし、出る HOLD_OUT 秒前までに戻す（動画が止まる・流れ出す瞬間は動画と同じ絵）。
 // 背景はほぼ無地なので、絵ごと動かしても背景の動きは目立たない。
 const HOLD_IN=.6,HOLD_OUT=.5,HOLD_SWAY=.5;
 function holdMotion(segments,t,now){
   const s=segments.find(s=>t<s.end);
   const amount=s?.hold?ease(Math.max(0,Math.min(1,(t-s.start)/HOLD_IN,(s.end-t)/HOLD_OUT))):0;
   if(!(amount>0))return {scale:1,angle:0};
   return {scale:Math.round((1+(breathAt(now)-1)*amount)*1000)/1000,
     angle:Math.round(HOLD_SWAY*Math.sin(2*Math.PI*now/SWAY_PERIOD)*amount*100)/100};
 }
 const api={videoRoute,videoPlan,videoAt,holdMotion,HOLD_IN,HOLD_OUT,videoLead,VIDEO_LATE,VIDEO_HOP,VIDEO_RATE_MAX,VIDEO_LEAD_MAX,VIDEO_SETTLE,mouthPoseAt,mouthMatrix,mouthMixAt,MOUTH_FADE,MOUTH_LEAD,breathAt,bodyMotion,gazeTimeline,gazeAt,mouthLevels,mouthAt,vowelOf,mouthShapes,smoothShapes,settleSmallMouths,shapeAt,gestureLead,poseAt,blinkAt,eyesAt,timelineAt,phrases,poseTimeline,avatarOpacity,
   MOUTH_RATE,SHAPE_RATE,GESTURE_LEAD,GESTURE_HOLD,LAYER_FADE,IN_SECONDS,FADE_SECONDS};
 if(typeof module!=='undefined')module.exports=api;else root.AITuberAvatarCore=api;
})(typeof globalThis!=='undefined'?globalThis:this);
