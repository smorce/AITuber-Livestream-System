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
 // envelope の作業用の配列（発話ごと・コマごとに確保しない）。帯ごとの cos・sin は間引いた後の rate ごとに1回だけ求める。
 const VOWEL_LIST=Object.entries(VOWELS),lpcR=new Float64Array(LPC_ORDER+1),lpcA=new Float64Array(LPC_ORDER+1),lpcNext=new Float64Array(LPC_ORDER+1);
 const bandEnv=new Float64Array(VOWEL_BANDS.length);
 let lpcY=new Float64Array(0),bandRate=NaN,bandCos=null,bandSin=null;
 function bandTables(rate){
   if(rate===bandRate)return;
   bandCos=new Float64Array(VOWEL_BANDS.length*(LPC_ORDER+1));bandSin=new Float64Array(bandCos.length);
   VOWEL_BANDS.forEach((hz,b)=>{
     const w=2*Math.PI*hz/rate;
     for(let k=0;k<=LPC_ORDER;k++){bandCos[b*(LPC_ORDER+1)+k]=Math.cos(w*k);bandSin[b*(LPC_ORDER+1)+k]=Math.sin(w*k);}
   });
   bandRate=rate;
 }
 // 平均を引いた包絡を bandEnv に書く（20帯）。
 function envelope(segment,sampleRate){
   // 約11kHzに間引き、高域を強調して窓を掛け、自己相関からLPC係数を求める（Levinson-Durbin）。
   const step=Math.max(1,Math.round(sampleRate/11025)),rate=sampleRate/step,n=Math.floor(segment.length/step);
   if(lpcY.length<n)lpcY=new Float64Array(n);
   const y=lpcY;
   for(let i=0;i<n;i++){let s=0;for(let j=0;j<step;j++)s+=segment[i*step+j];y[i]=s/step;}
   for(let i=n-1;i>0;i--)y[i]-=.63*y[i-1];
   for(let i=0;i<n;i++)y[i]*=.54-.46*Math.cos(2*Math.PI*i/(n-1));
   const R=lpcR;
   for(let k=0;k<=LPC_ORDER;k++){let s=0;for(let i=k;i<n;i++)s+=y[i]*y[i-k];R[k]=s;}
   R[0]*=1.001;
   let a=lpcA,next=lpcNext,err=R[0];a.fill(0);a[0]=1;
   for(let i=1;i<=LPC_ORDER;i++){
     let acc=R[i];for(let j=1;j<i;j++)acc+=a[j]*R[i-j];
     const k=-acc/err;next.set(a);
     for(let j=1;j<i;j++)next[j]=a[j]+k*a[i-j];
     next[i]=k;const done=a;a=next;next=done;err*=1-k*k;
   }
   bandTables(rate);
   const env=bandEnv;
   for(let b=0;b<env.length;b++){
     let re=0,im=0;
     for(let k=0;k<=LPC_ORDER;k++){re+=a[k]*bandCos[b*(LPC_ORDER+1)+k];im-=a[k]*bandSin[b*(LPC_ORDER+1)+k];}
     env[b]=-10*Math.log10(re*re+im*im);
   }
   let sum=0;for(let b=0;b<env.length;b++)sum+=env[b];
   const mean=sum/env.length;
   for(let b=0;b<env.length;b++)env[b]-=mean;
   return env;
 }
 function vowelOf(segment,sampleRate){
   const env=envelope(segment,sampleRate);
   let best='a',dist=Infinity;
   for(const [vowel,ref] of VOWEL_LIST){
     let d=0;for(let i=0;i<env.length;i++)d+=(env[i]-ref[i])**2;
     if(d<dist){dist=d;best=vowel;}
   }
   return best;
 }
 // 1コマだけの母音は隣の母音で埋める（前を優先。先頭は次）。閉じた口と半分の口は1コマでも残す（パクパクの切れ目）。
 const shut=s=>s==='closed'||s==='half';
 function smoothShapes(shapes){
   const out=shapes.slice();
   for(let i=0;i<out.length;i++){
     if(shut(out[i]))continue;
     const prev=i>0?out[i-1]:null,next=i+1<out.length?shapes[i+1]:null;
     if(prev===out[i]||next===out[i])continue;
     const fill=prev&&!shut(prev)?prev:next&&!shut(next)?next:null;
     if(fill)out[i]=fill;
   }
   return out;
 }
 // 1コマごとの口の開き（open・half・closed）。
 // 閉じる：無音、近く（前後 MOUTH_PEAK_SPAN コマ）の山より MOUTH_DIP dB 以上静か、前後のコマより MOUTH_SHUT dB 以上低い深い谷。
 // 半分：前後のコマより MOUTH_VALLEY dB 以上低い浅い谷（実際の話し方でも、音の間で口は閉じきらない）。
 // 前後が閉じた1コマだけの口は、閾値より MOUTH_FAINT dB 以上大きくなければ閉じる（息継ぎで口が一瞬開かないように）。
 // 2コマ以上開いた口が閉じるときは、その前の1コマを半分にして、ゆっくり閉じて見せる。
 const MOUTH_DIP=25,MOUTH_SHUT=12,MOUTH_VALLEY=5,MOUTH_PEAK_SPAN=6,MOUTH_FAINT=10;
 // Math.max(...a.slice(from,to))（0<=from）と同じ値を、配列を作らずに求める（NaN があれば NaN、+0 は -0 より大きい）。
 function maxOf(a,from,to){
   let m=-Infinity;
   for(let i=from,end=Math.min(to,a.length);i<end;i++){
     const v=a[i];
     if(v!==v)return NaN;
     if(v>m)m=v;else if(v===0&&m===0)m+=v;
   }
   return m;
 }
 function mouthOpenings(db,threshold){
   const found=closeWideValleys(db,db.map((d,i)=>{
     const peak=maxOf(db,Math.max(0,i-MOUTH_PEAK_SPAN),i+MOUTH_PEAK_SPAN+1);
     const depth=i>0&&i+1<db.length?Math.min(db[i-1],db[i+1])-d:0;
     if(d<threshold||d<peak-MOUTH_DIP||depth>=MOUTH_SHUT)return 'closed';
     return depth>=MOUTH_VALLEY?'half':'open';
   }));
   const shut=i=>(found[i]??'closed')==='closed';
   const state=found.map((s,i)=>s!=='closed'&&shut(i-1)&&shut(i+1)&&db[i]<threshold+MOUTH_FAINT?'closed':s);
   for(let i=2;i<state.length;i++)if(state[i]==='closed'&&state[i-1]==='open'&&state[i-2]==='open')state[i-1]='half';
   return state;
 }
 // MOUTH_LONG コマ以上続く開き（open・half）の中では、隣のコマだけでなく前後 MOUTH_GAP_SPAN コマの山と比べる。
 // 両側の山より MOUTH_SHUT dB（MOUTH_VERY_LONG コマ以上なら声が大きくても MOUTH_LONG_SHUT dB）以上低い谷の底
 // （隣より大きくないコマ）を閉じ、幅のある谷でも開きっぱなしにしない。
 // 閉じるコマの前後には開きを MOUTH_KEEP コマ残し、近い谷は深い方を選ぶ（パカパカを増やさない）。
 // 短い開きと、山のない安定した長音・小声は変えない。
 const MOUTH_LONG=8,MOUTH_VERY_LONG=12,MOUTH_LONG_SHUT=7.5,MOUTH_GAP_SPAN=3,MOUTH_KEEP=3;
 function closeWideValleys(db,state){
   const out=state.slice();
   for(let start=0;start<state.length;){
     let end=start;
     while(end<state.length&&state[end]!=='closed')end++;
     const need=end-start>=MOUTH_VERY_LONG?MOUTH_LONG_SHUT:MOUTH_SHUT,valleys=[];
     for(let i=start+MOUTH_KEEP;end-start>=MOUTH_LONG&&i<end-MOUTH_KEEP;i++){
       const left=maxOf(db,i-MOUTH_GAP_SPAN,i);
       const right=maxOf(db,i+1,i+1+MOUTH_GAP_SPAN);
       const depth=Math.min(left,right)-db[i];
       if(db[i]<=db[i-1]&&db[i]<=db[i+1]&&depth>=need)valleys.push({i,depth});
     }
     const chosen=[];
     for(const v of valleys.sort((a,b)=>b.depth-a.depth))if(chosen.every(c=>Math.abs(c-v.i)>MOUTH_KEEP))chosen.push(v.i);
     for(const i of chosen)out[i]='closed';
     start=end+1;
   }
   return out;
 }
 // 小さい口の直後に半開きを挟むと、閉じる途中で口が大きく見える。
 // 音量から検出した閉じと、短い母音の持続時間はそのまま使う。
 const SMALL_MOUTHS=new Set(['i','e','u']);
 function settleSmallMouths(shapes){
   const out=shapes.slice();
   for(let i=1;i<out.length;i++){
     if(out[i]==='half'&&SMALL_MOUTHS.has(out[i-1]))out[i]=out[i-1];
   }
   return out;
 }
 function stereoSample(left,right){
   // 旧平均と同じく +0 から始め、チャンネルごとの加算直後に丸める。
   return Math.fround(Math.fround(0+left/2)+right/2);
 }
 // コマごとの二乗和（先頭から順に足す）。小さな関数に分け、mouthTrack 本体が最適化される前でも
 // サンプルごとの途中の数値をヒープに作らないようにする（60秒で数十 MB の短命な割り当てと GC を避ける）。
 function monoEnergy(data,start,end){
   let sum=0;
   for(let j=start;j<end;j++)sum+=data[j]*data[j];
   return sum;
 }
 function stereoEnergy(left,right,start,end){
   let sum=0;
   for(let j=start;j<end;j++){
     const sample=stereoSample(left[j],right[j]);
     sum+=sample*sample;
   }
   return sum;
 }
 function mixedEnergy(mixed,start,end){
   let sum=0;
   for(let j=start;j<end;j++){
     const sample=mixed(j);
     sum+=sample*sample;
   }
   return sum;
 }
 // 動画の口は同じ絵を使う「い・う・お」も横幅と高さで区別する。
 const LIP_SIZE={a:[1,1],i:[1.10,.72],u:[.76,.91],e:[1.14,.66],o:[.89,1.37],half:[.95,.68],closed:[1,.55]};
 function articulate(raw,db){
   const shapes=smoothShapes(raw);
   const widths=shapes.map(shape=>LIP_SIZE[shape][0]);
   const openings=shapes.map((shape,i)=>{
     const peak=maxOf(db,Math.max(0,i-3),i+4);
     const depth=Number.isFinite(db[i])?Math.min(1,(peak-db[i])/18):1;
     const strength=Math.max(0,Math.min(1,(db[i]+40)/27));
     // 声量の谷でも、発声中の「あ」が次の強い「え」より平たくならないようにする。
     const height=LIP_SIZE[shape][1]*(.68+.35*strength)*(1-.38*depth);
     return shape==='a'&&db[i]>=-32?Math.max(.72,height):height;
   });
   return {shapes,widths,openings};
 }
 // 休止の両端だけは約10ms刻みで切る。短い谷は従来の浅い閉じに任せる。
 const GATE_RATE=96,VIDEO_FADE=.028;
 function videoEnvelope(channels,sampleRate){
   const step=sampleRate/GATE_RATE,length=channels[0]?.length||0;
   const quiet=new Uint8Array(Math.ceil(length/step));
   const strong=new Uint8Array(quiet.length),power=new Float32Array(quiet.length);
   let start=0;
   for(let i=0;i<quiet.length;i++){
     const lo=Math.round(i*step),hi=Math.min(length,Math.round((i+1)*step));
     let energy=0;
     for(const channel of channels)for(let j=lo;j<hi;j++)energy+=channel[j]*channel[j];
     power[i]=energy/Math.max(1,(hi-lo)*channels.length);
     strong[i]=energy>(hi-lo)*channels.length*.00316;
     if(energy>=(hi-lo)*channels.length*10**(-46/10))start=i+1;
     else if(i-start===5)quiet.fill(1,start,i+1);
     else if(i-start>5)quiet[i]=1;
   }
   // 24Hzの開き幅は次の母音を補間する。短い谷では96Hzの包絡線で開きを抑える。
   const contour=new Float32Array(power.length).fill(Infinity);
   for(let i=0;i<power.length;i++){
     if(power[i]>=.0001)continue;
     if(power[i-1]<.0001||power[i+1]<.0001)contour[i]=.44;
   }
   return {quiet,strong,power,contour};
 }
 function videoMouthTrack(channels,sampleRate,moras){
   const track=mouthTrack(channels,sampleRate,-40,true,moras);
   const {quiet,strong,power,contour}=videoEnvelope(channels,sampleRate);
   // 直前が強い拍なら開きを浅くしてから接触時間だけ閉じる。促音で強い母音を切らない。
   for(const [phone,from,to,confidence=1] of moras||[]){
     if(confidence<.4)continue;
     const lip=/^[mpb]/.test(phone);
     if(!lip&&phone!=='cl')continue;
     const tick=Math.round(from*GATE_RATE);
     // 有声破裂音の先行振動と母音の間に閉鎖があれば、強い破裂まで唇を保つ。
     if(phone.startsWith('b')){
       const stop=Math.min(power.length,Math.round(to*GATE_RATE));
       let gap=tick;
       while(gap<stop&&!quiet[gap])gap++;
       if(gap>tick&&gap<stop&&maxOf(power,tick,gap)<.00316&&
          maxOf(power,gap,stop)>4*maxOf(power,tick,gap))quiet.fill(1,tick,gap);
     }
     const fast=moras[0].length>3&&(to-from<.12||strong[tick-3]);
     if(!lip&&(strong[tick]||strong[tick+1]||to-from<.05))continue;
     if(fast&&lip){
       const prev=Math.floor(from*SHAPE_RATE)-1;
       if(prev>=0)track.openings[prev]*=.78;
     }
     // 60fpsで少なくとも1コマは閉じるように、速い拍でも96Hzの2枠を使う。
     const begin=lip?from-(fast ? 2/GATE_RATE : .042):from;
     const end=lip?from:Math.min(to,from+.065);
     quiet.fill(1,Math.max(0,Math.round(begin*GATE_RATE)),Math.round(end*GATE_RATE));
   }
   return {...track,quiet,contour};
 }
 function mouthTrack(channels,sampleRate,threshold=THRESHOLDS.half,video=false,moras=null){
   const channel=channels[0],length=channel?.length||0,db=[];
   const right=channels.length===2&&channel instanceof Float32Array&&channels[1] instanceof Float32Array?channels[1]:null;
   // RMS は二乗し、母音判定は +0 から加算するので、入力の -0 が残っても結果は同じ。
   const mono=!right&&channels.length===1&&channel instanceof Float32Array?channel:null;
   // それ以外（3チャンネル以上・通常の配列など）は、旧平均と同じく +0 から各チャンネルを足すたびに Float32 に丸めた値を
   // その場で求め、入力長の平均用配列を作らない。
   const mixed=mono||right?null:j=>{
     let sample=0;
     for(let c=0;c<channels.length;c++)sample=Math.fround(sample+channels[c][j]/channels.length);
     return sample;
   };
   const frame=sampleRate/SHAPE_RATE,span=Math.round(sampleRate*.04);
   for(let i=0;i*frame<length;i++){
     const start=Math.round(i*frame),end=Math.min(length,Math.round((i+1)*frame));
     const sum=right?stereoEnergy(channel,right,start,end):mono?monoEnergy(mono,start,end):mixedEnergy(mixed,start,end);
     db.push(end>start&&sum>0?10*Math.log10(sum/(end-start)):-Infinity);
   }
   // 開いたコマの母音は、コマの真ん中 40ms で判定する。
   let mixedWindow;
   // 動画では強い子音を谷だけで閉じず、開き幅で強弱を表す。
   const states=video?db.map(d=>d<threshold?'closed':'open'):mouthOpenings(db,threshold);
   // 強い母音の直後に一度途切れ、短い息だけが続いて休止する場合は開き直さない。
   if(video)for(let i=2;i<states.length;i++){
     if(states[i]!=='open'||states[i-1]!=='closed'||maxOf(db,Math.max(0,i-5),i-1)<-20)continue;
     let end=i;
     while(end<i+4&&states[end]==='open'&&db[end]<-35)end++;
     if(states[end]==='closed'&&states[end+1]==='closed')states.fill('closed',i,end);
   }
   if(moras?.length){
     // モーラ境界を越えたら次の母音へ。休止と撥音・促音は小さくし、完全な休止は上の判定で閉じる。
     const backup=moras.some(m=>m[3]<.4)?mouthTrack(channels,sampleRate,threshold,true):null;
     let index=0;
     const targets=states.map((state,i)=>{
       const t=(i+.5)/SHAPE_RATE;
       while(index+1<moras.length&&t>=moras[index][2])index++;
       const [phone,from,to,confidence=1]=moras[index];
       if(confidence<.4)return backup.shapes[i];
       if(state==='closed')return state;
       if(t<from-.025||t>to+.025||phone==='N'||phone==='cl')return 'half';
       return phone.slice(-1);
     });
     return articulate(targets,db);
   }
   function classify(segment){
     const vowel=vowelOf(segment,sampleRate);
     // 定型文「何」「まあ」で観測した広い山。直前の LPC 解析の約1.24・1.44 kHz を使う。
     if(video&&vowel==='o'&&bandEnv[11]>10&&bandEnv[12]>10)return 'a';
     return vowel;
   }
   const shapes=states.map((state,i)=>{
     if(state!=='open')return state;
     const start=Math.max(0,Math.round((i+.5)*frame-span/2)),end=Math.min(length,start+span);
     if(mono){
       const segment=mono.subarray(start,end);
       return segment.length>=span/2?classify(segment):'closed';
     }
     const size=end-start;
     if(size<span/2)return 'closed';
     mixedWindow??=new Float32Array(Math.min(length,span));
     if(right)for(let j=0;j<size;j++)mixedWindow[j]=stereoSample(channel[start+j],right[start+j]);
     else for(let j=0;j<size;j++)mixedWindow[j]=mixed(start+j);
     return classify(size===mixedWindow.length?mixedWindow:mixedWindow.subarray(0,size));
   });
   if(video)return articulate(shapes,db);
   // 同じ母音を発している間も、声の強弱であごの開きが変わる。安定した長音には周期運動を足さない。
   const openings=db.map(d=>.58+.47*Math.max(0,Math.min(1,(d-threshold)/30)));
   const settled=settleSmallMouths(smoothShapes(shapes));
   return {shapes:settled,openings:smoothOpenings(openings,settled)};
 }
 // 開き幅を前後1コマと対称に（自分2：隣1）ならし、声の強弱による速い上下の揺れを小さくする。
 // 閉じたコマは混ぜず値も変えないので、閉じる時刻と、閉じた口に挟まれた短い音節の開きはそのまま。
 function smoothOpenings(openings,shapes){
   return openings.map((v,i)=>{
     if(shapes[i]==='closed')return v;
     let sum=2*v,weight=2;
     if(i>=1&&shapes[i-1]!=='closed'){sum+=openings[i-1];weight++;}
     if(i+1<openings.length&&shapes[i+1]!=='closed'){sum+=openings[i+1];weight++;}
     return sum/weight;
   });
 }
 function mouthShapes(channels,sampleRate,threshold){
   return mouthTrack(channels,sampleRate,threshold).shapes;
 }
 function openingAt(openings,position){
   if(!openings?.length||!(position>=0))return 1;
   const f=Math.min(openings.length-1,Math.max(0,position*SHAPE_RATE-.5));
   const i=Math.floor(f),next=openings[Math.min(i+1,openings.length-1)];
   return openings[i]+(next-openings[i])*(f-i);
 }
 // 口の形が変わったコマの始めの MOUTH_FADE 秒は、前の口と重ねる（絵の差し替えで口が跳ばないように）。
 const MOUTH_FADE=.015;
 function mouthMixAt(shapes,position,fade=MOUTH_FADE){
   const mouth=shapeAt(shapes,position);
   if(!(position>=0))return {mouth,previous:mouth,mix:1};
   const i=Math.floor(position*SHAPE_RATE),previous=i>0?shapes[i-1]||'closed':'closed';
   const duration=mouth==='closed'||previous==='closed'?MOUTH_FADE:fade;
   const mix=ease((position-i/SHAPE_RATE)/duration);
   return previous===mouth||mix>=1?{mouth,previous:mouth,mix:1}:{mouth,previous,mix};
 }
 // 開いた口に挟まれた1コマだけの閉じ（音節の切れ目）。描くと1コマだけ閉じてすぐ開き、ガタついて見える。
 // 描くときは閉じた絵にせず、前のコマの真ん中から次のコマの真ん中まで、開き幅を最大 MOUTH_BLIP_DIP の割合だけ
 // なめらかに小さくする（一番閉じるのは閉じのコマの真ん中で、時刻はずらさない）。形は閉じのコマの前半が前の口、後半が次の口。
 // 2コマ以上の閉じ・語頭・語尾の閉じは今までどおり閉じる。
 const MOUTH_BLIP_DIP=.6;
 function isBlip(shapes,i){
   return shapes[i]==='closed'&&i>0&&i+1<shapes.length&&shapes[i-1]!=='closed'&&shapes[i+1]!=='closed';
 }
 // position が浅い閉じの範囲なら {mouth,previous,mix,opening}、それ以外は null。
 function blipAt(shapes,openings,position){
   // 候補は g の前後の2コマ。両方なら近い方（同じ距離なら前）。
   const g=position*SHAPE_RATE-.5,c0=Math.floor(g),c1=c0+1;
   const ok0=Math.abs(g-c0)<1&&isBlip(shapes,c0),ok1=Math.abs(g-c1)<1&&isBlip(shapes,c1);
   const c=ok0&&ok1?(Math.abs(g-c0)-Math.abs(g-c1)>0?c1:c0):ok0?c0:ok1?c1:undefined;
   if(c===undefined||!openings?.length)return null;
   const before=shapes[c-1],after=shapes[c+1],f=g+.5,base=openings[c-1]+(openings[c+1]-openings[c-1])*(g-c+1)/2;
   const opening=base*(1-MOUTH_BLIP_DIP*(1+Math.cos(Math.PI*(g-c)))/2);
   if(f<c)return {...mouthMixAt(shapes,position),opening};
   if(f<c+.5)return {mouth:before,previous:before,mix:1,opening};
   const mix=f<c+1?ease((position-(c+.5)/SHAPE_RATE)/MOUTH_FADE):1;
   return before===after||mix>=1?{mouth:after,previous:after,mix:1,opening}:{mouth:after,previous:before,mix,opening};
 }
 // 口（形・開き・あご）だけを mouthLead 秒先の音声に合わせる。体・終わりの判定は position のまま。
 function mouthState(speech,position){
   const at=position+(speech?.mouthLead??0),on=!!speech&&Number.isFinite(at)&&at<speech.duration;
   if(speech?.quiet?.[Math.floor(at*GATE_RATE)])return {opening:1,mouth:'closed',previousMouth:'closed',mouthMix:1,jaw:0};
   const blip=on?blipAt(speech.shapes,speech.openings,at):null;
   const mouth=blip??(on?mouthMixAt(speech.shapes,at,speech.widths?VIDEO_FADE:MOUTH_FADE):{mouth:'closed',previous:'closed',mix:1});
   // 小さい口をさらに縮めると閉じたように見えるため、上限だけを設ける。
   const limit=speech?.contour?.[Math.floor(at*GATE_RATE)]??Infinity;
   const opening=Math.min(limit,blip?blip.opening:on?openingAt(speech.openings,at):1);
   return {opening,mouth:mouth.mouth,previousMouth:mouth.previous,mouthMix:mouth.mix,jaw:on&&speech.jaw?jawAt(speech.jaw,at):0};
 }
 // 音声を予約するまでの遅らせ（描画の準備は別）。口を先に進める分も待ち、語頭の口を欠かさない。
 function audioDelay(speech){
   return Math.max(speech.lead,speech.mouthLead??0);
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
 // 追跡の1〜2コマだけの跳ね（遷移動画で口の位置・角度・倍率がまとめて外れる）は、前後対称の5コマの中央値で前後に合わせる。
 // 中央値なので等速・単調な動きと3コマ以上続く動きは変えず、遅れもしない。最初と最後のコマはそのまま（端の2コマ目は3コマの中央値）。
 const POSE_SPAN=2,poseCache=new WeakMap();
 // 結果は、どのコマも4つの数（NaN なし）なら Float64Array（コマ i の k 番目が [4*i+k]）、それ以外は配列の配列。
 function steadyFrames(frames){
   let out=poseCache.get(frames);
   if(out)return out;
   out=steadyFlat(frames);
   if(!out){
     const median=a=>a.sort((p,q)=>p-q)[a.length>>1];
     out=frames.map((frame,i)=>{
       const span=Math.min(POSE_SPAN,i,frames.length-1-i);
       return frame.map((_,k)=>median(frames.slice(i-span,i+span+1).map(f=>f[k])));
     });
   }
   poseCache.set(frames,out);
   return out;
 }
 // 前後 span コマ（最大5点）の中央値を、並べ替えずに求める：安定な並べ替えで真ん中に来る値＝自分より小さい値と、
 // 前にある同じ値の数がちょうど span の値（-0 と 0 も並べ替えと同じものを選ぶ）。
 function steadyFlat(frames){
   const n=frames.length;
   if(!n)return null;
   for(let i=0;i<n;i++){
     const f=frames[i];
     if(!Array.isArray(f)||f.length!==4)return null;
     for(let k=0;k<4;k++)if(typeof f[k]!=='number'||f[k]!==f[k])return null;
   }
   const out=new Float64Array(4*n);
   for(let i=0;i<n;i++){
     const span=Math.min(POSE_SPAN,i,n-1-i),lo=i-span,hi=i+span;
     for(let k=0;k<4;k++){
       for(let j=lo;j<=hi;j++){
         const v=frames[j][k];let rank=0;
         for(let q=lo;q<=hi;q++){const w=frames[q][k];if(w<v||(w===v&&q<j))rank++;}
         if(rank===span){out[4*i+k]=v;break;}
       }
     }
   }
   return out;
 }
 function mouthPoseAt(track,time){
   const frames=steadyFrames(track.frames);
   if(frames instanceof Float64Array){
     const n=frames.length>>2,f=Math.min(n-1,Math.max(0,time*track.fps));
     if(Number.isNaN(f))throw new TypeError('Mouth pose frame index is NaN');
     const i=Math.floor(f),t=f-i,a=4*i,b=4*Math.min(n-1,i+1);
     return {x:frames[a]+(frames[b]-frames[a])*t,y:frames[a+1]+(frames[b+1]-frames[a+1])*t,
       angle:frames[a+2]+(frames[b+2]-frames[a+2])*t,scale:frames[a+3]+(frames[b+3]-frames[a+3])*t};
   }
   const f=Math.min(frames.length-1,Math.max(0,time*track.fps));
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
 // 結果は clips（配列）ごとに覚える。各動画の from・to・duration を覚えたときと比べ、1つでも変わっていれば（追加・削除も）作り直す。
 // 呼び出し側が結果を書き換えても覚えた値が変わらないよう、写しを返す。
 const routeCache=new WeakMap();
 function routeTable(clips){
   let table=routeCache.get(clips);
   if(table&&table.from.length===clips.length){
     let same=true;
     for(let i=0;i<clips.length;i++){const c=clips[i];if(c==null||c.from!==table.from[i]||c.to!==table.to[i]||c.duration!==table.duration[i]){same=false;break;}}
     if(same)return table;
   }
   const n=clips.length,out=new Map(),from=new Array(n),to=new Array(n),duration=new Array(n);
   for(let i=0;i<n;i++){
     // 穴や null を含む配列は覚えない（元の forEach のふるまいのまま求める）。
     if(!(i in clips)||clips[i]==null){routeCache.delete(clips);return null;}
     const c=clips[i];from[i]=c.from;to[i]=c.to;duration[i]=c.duration;
     if(!out.has(c.from))out.set(c.from,[]);
     out.get(c.from).push(i);
   }
   table={from,to,duration,out,routes:new Map()};
   routeCache.set(clips,table);
   return table;
 }
 function videoRoute(clips,from,to){
   if(from===to)return [];
   const table=routeTable(clips);
   if(!table)return searchRoute(clips,from,to);
   let byTo=table.routes.get(from);
   if(!byTo)table.routes.set(from,byTo=new Map());
   if(!byTo.has(to))byTo.set(to,searchRoute(clips,from,to,table));
   const route=byTo.get(to);
   return route&&route.slice();
 }
 // table があれば、from ごとの動画の番号（番号順）だけをなめる（clips.forEach と同じ順）。
 function searchRoute(clips,from,to,table){
   const best=new Map([[from,{time:0,route:[]}]]),done=new Set();
   for(;;){
     let at=null;
     for(const [key,v] of best)if(!done.has(key)&&(at===null||v.time<best.get(at).time))at=key;
     if(at===null)return null;
     if(at===to)return best.get(at).route;
     done.add(at);
     const visit=(c,i)=>{
       if(c.from!==at||c.to===at)return;
       const time=best.get(at).time+c.duration+(best.get(at).route.length?VIDEO_HOP:0);
       if(!best.has(c.to)||time<best.get(c.to).time)best.set(c.to,{time,route:[...best.get(at).route,i]});
     };
     if(table){for(const i of table.out.get(at)??[])visit(clips[i],i);}
     else clips.forEach(visit);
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
 // 間に合わない身ぶり（lateFor）は省く。着いたら、その身ぶりに戻る動画をすぐ流す（なければ VIDEO_SETTLE 秒止まって見せる）。待つ間は、今のキーフレームに戻る動画が収まれば流し、収まらなければ止める。
 function videoPlan(graph,duration,cues){
   const {clips,home,keyframes}=graph,length=route=>routeLength(clips,route);
   const chained=videoChain(graph,duration,cues);
   if(chained){
     if(longestLoopRun(chained,clips)<=VIDEO_LOOP_REPEAT_MAX)return chained;
     // 1.0 倍のしゃべり待ちで行って戻る道が収まらず、同じしゃべり待ちが3本以上続く発話は、
     // この変更の前と同じ速さ（VIDEO_LOOP_RATE_WIDE）で立て直す。見え方（予備の身ぶり・繰り返しの上限）を優先する。
     const legacy=videoChain(graph,duration,cues,true);
     return legacy&&longestLoopRun(legacy,clips)<=VIDEO_LOOP_REPEAT_MAX?legacy:chained;
   }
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
     // 着いたら、身ぶりに戻る動画（短い方）をすぐ流す。なければ VIDEO_SETTLE 秒止めて見せる。
     const own=clips.map((c,k)=>k).filter(k=>clips[k].from===at&&clips[k].to===at).sort((a,b)=>clips[a].duration-clips[b].duration);
     if(own.length){push(own[0],t,t+clips[own[0]].duration,0,false);t+=clips[own[0]].duration;last=own[0];}
     else wait(t+VIDEO_SETTLE);
   }
   const back=videoRoute(clips,at,home);
   if(back&&back.length)travel(back,duration);
   // 最後の待ち：もう動き出さないので、戻る動画が収まらなくても流して固まらないようにする（話し終わりで待機動画へ重ねて切り替わる）。
   const own=clips.map((c,k)=>k).filter(k=>clips[k].from===at&&clips[k].to===at);
   while(t<duration&&own.length){
     const fit=own.map((_,k)=>own[(loops+k)%own.length]).find(i=>clips[i].duration<=duration-t+1e-9);
     const i=fit??own.reduce((a,b)=>clips[b].duration<clips[a].duration?b:a);
     push(i,t,t+clips[i].duration,0,false);t+=clips[i].duration;last=i;loops++;
   }
   if(t<duration)wait(duration);
   return segments;
 }
 // ---- しゃべり待ち動画でつなぐ予定（どのキーフレームにも、そこに戻る動画があるとき）----
 // 身ぶりの間は、移る動画（VIDEO_FIT_TRAVEL 倍の間）と、着いた身ぶりのしゃべり待ち動画（VIDEO_FIT_LOOP 倍の間、0本以上）で止めずに埋める。
 // 動画は使う範囲（in/out）だけ流す。最後の身ぶりは話し終わりの VIDEO_FIT_TAILS 秒後（なるべく VIDEO_FIT_TAIL 秒後）まで動き続け
 // （すぐ戻らず余韻を見せる）、それから VIDEO_FIT_RETURN 倍で正面へ戻る。身ぶりは言葉の時刻の VIDEO_FIT_EARLY 秒前から
 // VIDEO_FIT_LATE 秒後（次のタグに間に合う範囲）までに着ける。着けない身ぶりは省く。
 // 速さが 1 から離れるほど・遅れるほど高くつく点数が最も低い並びを、着く時刻を VIDEO_FIT_STEP 秒刻みで試して選ぶ。
 // しゃべり待ち（同じキーフレームに戻る動画）は 1.0 倍（元動画と同じ速さ）で流す。整数回の繰り返しと、
 // 移る動画の速さ（VIDEO_FIT_TRAVEL）・着く時刻・余韻（VIDEO_FIT_TAILS）で端数を吸収する。
 // それでも 1.0 に収まらない（素材のしゃべり待ちの尺の刻みが粗い）ときだけ、この範囲まで許す（±5%）。
 // ±5% は、体の小さな揺れでは見分けにくい上限。これより狭いと、整数回で足りない端数が
 // 移る動画の速さの範囲（VIDEO_FIT_TRAVEL）に収まらず、身ぶりを落とすか大きく遅らせるしかなくなる。
 const VIDEO_LOOP_RATE=[.95,1.05];
 // 1.0（VIDEO_LOOP_RATE）で収まらないときの最後の手段。旧来の範囲（1.0 を挟む ±10%）。
 // 身ぶりを落とす・同じしゃべり待ちを3回以上続けるより、少し速い/遅いしゃべり待ちを選ぶ。
 const VIDEO_LOOP_RATE_WIDE=[.8,1.1];
 // これより長い待ちは、行って戻る道を探す DP の状態（しゃべり待ちと移る動画の分け方）が増えすぎるため、
 // 変更前と同じ等速の並びで埋める。実発話の待ち（数秒〜20秒程度）は 1.0 のまま。
 const VIDEO_LOOP_DETOUR_MAX=30;
 const VIDEO_FIT_TRAVEL=[.8,1.4],VIDEO_FIT_LOOP=VIDEO_LOOP_RATE,VIDEO_FIT_RETURN=1.15,VIDEO_FIT_TAIL=.55,VIDEO_FIT_TAILS=[.5,1];
 const VIDEO_FIT_EARLY=.3,VIDEO_FIT_LATE=2.5,VIDEO_FIT_STEP=.1,VIDEO_FIT_SKIP=15;
 // 速さの加減速：区間の境目の前後 VIDEO_FIT_EASE 秒で、前後の区間の速さの間を直線で変える（境目で速さが跳ばない）。
 // 最初は待機動画と同じ等速から始め、最後は等速で終える。どの瞬間の速さも VIDEO_FIT_RATE の間に収める。
 const VIDEO_FIT_EASE=.4,VIDEO_FIT_RATE=[.7,1.5];
 // 最後のしゃべり待ちも 1.0 倍。余韻の時間（VIDEO_FIT_TAILS）に入る整数回を選ぶ。
 // 1.0（VIDEO_LOOP_RATE）では余韻の時間に収まる並びが無い場合だけ、この範囲まで速さを変えて収める（最後の手段）。
 const VIDEO_FIT_LAST=[.7,1.2];
 // しゃべり待ちの速さの費用。1.0 は 0、そこから離れるほど高い（範囲の端は 0.4）。1.0 で流せる並びがあるなら、
 // 余韻の位置の好み（TAIL_COST）や少しの着く時刻の差より速さを優先する（0.3 は着く時刻の遅れ 1.2 秒ぶんに相当）。
 const loopRateCost=r=>Math.abs(r-1)<1e-6?0:.3+40*(r-1)**2;
 // 余韻の位置の好み（0.55 秒後に戻り始めるのが最もよい。VIDEO_FIT_TAILS の範囲内ならどこでもよい）。
 const TAIL_COST=2;
 const span=c=>(c.out??c.duration)-(c.in??0);
 const rateCost=r=>4*(r-1)**2;
 // 予定の中で、同じキーフレームに戻る動画（しゃべり待ち）が続けて何本並ぶかの最大。
 function longestLoopRun(segments,clips){
   let run=0,most=0;
   for(const s of segments){const c=clips[s.clip];run=c&&c.from===c.to?run+1:0;if(run>most)most=run;}
   return most;
 }
 // start〜end に、動画の中を distance 秒ぶん進む区間。速さは from から始まり to で終わり、間は一定（rate）。
 // 一定の部分の速さが VIDEO_FIT_RATE を外れるときは、加減速の時間を短くして収める（境目の速さは変えない）。
 function eased(clip,start,end,offset,distance,from,to){
   let time=Math.min(VIDEO_FIT_EASE,(end-start)/3),rate;
   for(;;){
     rate=(distance-(from+to)*time/2)/(end-start-time);
     if(rate>=VIDEO_FIT_RATE[0]&&rate<=VIDEO_FIT_RATE[1])break;
     // 平均がちょうど上下限なら、加減速を残すと一定部分が限界を超える。誤差を0.1ミリ秒未満に抑える。
     if(time<.0001){rate=Math.max(VIDEO_FIT_RATE[0],Math.min(VIDEO_FIT_RATE[1],rate));break;}
     time/=2;
   }
   return {clip,start,end,offset,hold:false,rate,ease:{from,to,time}};
 }
 // キーフレーム at で待つ間に流す、しゃべり待ち動画の並び（span は使う範囲の合計）。同じ動画が続かないよう順に回す。
 function fillers(clips,at,limit){
   const loops=clips.map((c,i)=>i).filter(i=>clips[i].from===at&&clips[i].to===at).sort((a,b)=>span(clips[b])-span(clips[a]));
   const out=[{seq:[],span:0}];
   for(let first=0;first<loops.length;first++){
     const seq=[];let total=0;
     while(total<limit){const i=loops[(first+seq.length)%loops.length];seq.push(i);total+=span(clips[i]);out.push({seq:[...seq],span:total});}
   }
   return out;
 }
 // gap 秒を、しゃべり待ち（使う範囲の合計 wait 秒）と移る動画（使う範囲の合計 move 秒）で埋める分け方。埋められなければ null。
 // しゃべり待ちは 1.0 倍（VIDEO_LOOP_RATE の間）で流し、残りを移る動画の速さ（VIDEO_FIT_TRAVEL の間）で吸収する。
 // 移る動画の速さの範囲から待ち時間の範囲が決まるので、その中で 1.0 に最も近い速さを選ぶ（端までしか寄れないときだけずれる）。
 // 1.0 では収まらない gap も、身ぶりを省かずに済むよう旧来の範囲（VIDEO_LOOP_RATE_WIDE）まで広げて探す（最後の手段）。
 // legacy なら、この変更の前と同じく旧来の範囲だけで探す（1.0 の並びで回り道が収まらない発話の立て直しに使う）。
 function split(gap,move,wait,legacy=false){
   const travelLo=move/VIDEO_FIT_TRAVEL[1],travelHi=move/VIDEO_FIT_TRAVEL[0];
   if(!wait){
     if(gap<travelLo-1e-9||gap>travelHi+1e-9)return null;
     return {travel:gap,cost:rateCost(move/gap)};
   }
   // 待ち時間 w=wait/rate、移る時間 travel=gap-w。w を [gap-travelHi, gap-travelLo] に収める rate の範囲を求める。
   const wLo=Math.max(1e-9,gap-travelHi),wHi=gap-travelLo;
   if(!legacy&&wHi>=wLo-1e-9){
     const [lo,hi]=VIDEO_LOOP_RATE;
     const l=Math.max(lo,wait/wHi),h=Math.min(hi,wait/wLo);
     if(l<=h+1e-9){
       const rate=Math.max(l,Math.min(h,1)),travel=gap-wait/rate;
       return {travel,cost:rateCost(move/travel)+loopRateCost(rate)};
     }
   }
   // 最後の手段：旧来の範囲。ここで見つからない gap だけを、身ぶりを省く（VIDEO_FIT_SKIP）対象にする。
   const wideLo=Math.max(travelLo,gap-wait/VIDEO_LOOP_RATE_WIDE[0]),wideHi=Math.min(travelHi,gap-wait/VIDEO_LOOP_RATE_WIDE[1]);
   if(wideLo>wideHi+1e-9)return null;
   let best=null;
   for(let k=0;k<=6;k++){
     const travel=wideLo+(wideHi-wideLo)*k/6,cost=rateCost(move/travel)+rateCost(wait/(gap-travel));
     if(!best||cost<best.cost)best={travel,cost};
   }
   return best;
 }
 // ---- 同じしゃべり待ちの繰り返しを抑える ----
 // 同じキーフレームのしゃべり待ち（話す1・話す2を合わせて）は続けてこの回数まで。超える待ちは、同じ時間に収まるよう
 // 別のキーフレームへ行って戻る道（行く動画・そこのしゃべり待ち 0〜2本・戻る動画）を挟む。行き先は LLM の候補
 // （cues の candidates）のうちまだ使っていないもの、使ったもの、説明の身ぶり（VIDEO_LOOP_NEUTRAL。出した後でもよい）と正面の順に選び、
 // この後に予定の身ぶりはなるべく避ける（LLM が予定と同じ候補しか出さないこともある）。直通の動画がない行き先は使わない（途中で関係のない姿勢を通るため）。
 const VIDEO_LOOP_REPEAT_MAX=2,VIDEO_LOOP_NEUTRAL=['palm_up','hand_chest','emphasis','think'];
 const ownLoops=(clips,at)=>clips.map((c,i)=>i).filter(i=>clips[i].from===at&&clips[i].to===at).sort((a,b)=>span(clips[b])-span(clips[a]));
 const seqSpan=(clips,seq)=>seq.reduce((t,i)=>t+span(clips[i]),0);
 // キーフレーム at のしゃべり待ちの並び方（0〜VIDEO_LOOP_REPEAT_MAX 本。動画が2本以上なら同じ動画は続けない）。
 function loopGroups(clips,at){
   const loops=ownLoops(clips,at),out=[[]];
   const grow=seq=>{
     if(seq.length>=VIDEO_LOOP_REPEAT_MAX)return;
     for(const i of loops)if(loops.length===1||seq[seq.length-1]!==i){const next=[...seq,i];out.push(next);grow(next);}
   };
   grow([]);
   return out.map(seq=>({seq,span:seqSpan(clips,seq),loop:seqSpan(clips,seq),cost:0}));
 }
 // at から行って戻れる行き先（choices[i]={key,cost}）ごとの、行って戻る並び。
 function detours(clips,at,choices){
   const out=[];
   for(const {key,cost,bit} of choices){
     const go=clips.findIndex(c=>c.from===at&&c.to===key),back=clips.findIndex(c=>c.from===key&&c.to===at);
     if(go<0||back<0||!ownLoops(clips,key).length)continue;
     for(const g of loopGroups(clips,key))out.push({key,bit,seq:[go,...g.seq,back],span:span(clips[go])+g.span+span(clips[back]),loop:g.span,cost:cost+.05+(g.seq.length?0:.3)});
   }
   return out;
 }
 // キーフレーム at で budget 秒待つ間の、繰り返しを抑えた並び。しゃべり待ち（VIDEO_LOOP_REPEAT_MAX 本まで）と行って戻る道を交互に並べる。
 // しゃべり待ちは 1.0 倍（VIDEO_LOOP_RATE の間）で流し、行って戻る道の移る動画（VIDEO_FIT_TRAVEL の間）で端数を吸収する。
 // 1.0 で収まる並びが無ければ、旧来どおり並び全体を同じ速さ（VIDEO_LOOP_RATE_WIDE）で流す（最後の手段）。
 // 直前と同じ行き先へ続けて行くのは高くつく（候補が2つ以上あれば交互に回る）。
 // idle なら等速で、行って戻る道で終わり（最後にしゃべり待ちを置かない）、残り（0より長く cap 秒以下）をしゃべり待ちで埋める並び。
 // 収まらなければ null。返すのは {seq, loopRate, travelRate}（旧来の等速なら {seq, uniform}）。
 function variedWait(clips,at,budget,choices,{idle=false,cap=0,legacy=false,range=VIDEO_LOOP_RATE_WIDE}={}){
   // 1.0 倍の並びでは、行き先のしゃべり待ちを1本以上流す道だけを使う（往復するだけの道は、身ぶりから離れて戻るだけで不自然）。
   const options=detours(clips,at,choices).filter(o=>legacy||idle||o.loop>1e-9);
   const groups=loopGroups(clips,at),limit=idle?budget:budget*VIDEO_FIT_RATE[1];
   // しゃべり待ちと移る動画を分ける探し方（1.0 を優先）は、短い待ちだけ。長い待ち・legacy は変更前の等速で探す。
   const precise=!idle&&!legacy&&budget<=VIDEO_LOOP_DETOUR_MAX;
   let best=null;
   const extend=(layer,opts)=>{
     const next=new Map();
     for(const s of layer.values())for(const o of opts){
       const total=s.span+o.span;
       if(total>limit+1e-9)continue;
       // 長い一区間で何度も姿勢を変える場合も、予備の候補を一巡させる。
       const last=o.key??s.last,seen=s.seen|o.bit;
       const cost=s.cost+o.cost+(o.key!==undefined&&o.key===s.last?1:0)+((s.seen&o.bit) ? 0.2 : 0);
       // ここから先で費用は減らないので、既に見つけた予定を上回れない経路は広げない。
       if(best&&cost>=best.cost)continue;
       const loops=s.loops+o.loop;
       // 同じ合計でも、しゃべり待ちと移る動画の分け方が違えば収まる速さが違う。分け方もキーに入れて両方残す。
       const key=Math.round(total*100)+'|'+last+(precise?'|'+Math.round(loops*100):'');
       if(!next.has(key)||cost<next.get(key).cost)next.set(key,{span:total,loops,cost,last,seen,prev:s,seq:o.seq});
     }
     return next;
   };
   const finish=(layer,check)=>{for(const s of layer.values()){const a=check(s);if(a!==null&&(!best||a.cost<best.cost))best={cost:a.cost,state:s,alloc:a};}};
   // しゃべり待ちを 1.0 倍（VIDEO_LOOP_RATE の間）で流し、移る動画で端数を吸収する分け方。
   // 移る時間 travel/v（v は VIDEO_FIT_TRAVEL）から、しゃべり待ちの時間 p=budget-travel/v の範囲を出し、
   // p が loops/loopRate になる loopRate を選ぶ。1.0 があれば必ず 1.0。
   const loopAlloc=(loops,travel)=>{
     const [rlo,rhi]=VIDEO_LOOP_RATE,[tlo,thi]=VIDEO_FIT_TRAVEL;
     if(travel<=1e-9){
       const rate=loops/budget;
       return rate>=rlo-1e-9&&rate<=rhi+1e-9?{cost:loopRateCost(rate),loopRate:rate,travelRate:1}:null;
     }
     if(loops<=1e-9){
       const rate=travel/budget;
       return rate>=tlo-1e-9&&rate<=thi+1e-9?{cost:rateCost(rate),loopRate:1,travelRate:rate}:null;
     }
     const pLo=Math.max(0,budget-travel/tlo),pHi=budget-travel/thi;
     if(pHi<0)return null;
     const lo=Math.max(pLo,loops/rhi),hi=Math.min(pHi,loops/rlo);
     if(lo>hi+1e-9)return null;
     const p=Math.max(lo,Math.min(hi,loops)),loopRate=loops/p,travelRate=travel/(budget-p);
     return {cost:loopRateCost(loopRate)+rateCost(travelRate),loopRate,travelRate};
   };
   // 行って戻る道は、行き先のしゃべり待ちを1本以上流す（往復するだけの道は、身ぶりから離れて戻るだけで不自然）。
   const fitsLoop=s=>{if(s.loops<=1e-9)return null;const a=loopAlloc(s.loops,s.span-s.loops);return a&&{...a,cost:s.cost+a.cost};};
   // 旧来：並び全体を同じ速さで流す。1.0 で収まる並びが無いときだけ使う。
   const fitsWide=s=>{
     const rate=s.span/budget;
     if(rate>=range[0]-1e-9&&rate<=range[1]+1e-9)return {cost:s.cost+rateCost(rate),uniform:rate};
     if(rate>=VIDEO_FIT_RATE[0]-1e-9&&rate<=VIDEO_FIT_RATE[1]+1e-9)return {cost:s.cost+rateCost(rate)+3,uniform:rate};
     return null;
   };
   const fitsIdle=s=>budget-s.span>1e-6&&budget-s.span<=cap+1e-9?{cost:s.cost}:null;
   const solve=check=>{
     best=null;
     let layer=extend(new Map([['',{span:0,loops:0,cost:0,last:null,prev:null,seq:[]}]]),groups);
     if(!idle)finish(layer,check);
     while(layer.size){
       layer=extend(layer,options);
       if(idle)finish(layer,check);
       layer=extend(layer,groups);
       if(!idle)finish(layer,check);
     }
     return best;
   };
   // legacy は旧来どおり、並び全体を同じ速さで流す。（1.0 の並びで回り道が収まらない発話の立て直し）
   const found=idle?solve(fitsIdle):precise?(solve(fitsLoop)||solve(fitsWide)):solve(fitsWide);
   if(!found)return null;
   const seq=[];
   for(let s=found.state;s;s=s.prev)seq.unshift(...s.seq);
   return {seq,...found.alloc};
 }
 // at で待つ間に行って戻る行き先の候補と、その高さ（低いほど先に選ぶ）。この後に予定のキーフレーム future（特にすぐ次の next）はなるべく避ける。
 function detourChoices(graph,candidates,used,at,future,next){
   const {home,keyframes}=graph,out=new Map();
   const add=(key,cost)=>{if(key!==at&&!out.has(key))out.set(key,cost+(key===next?8:future.has(key)?5:0));};
   candidates.forEach((g,i)=>{for(const [key,tags] of Object.entries(keyframes))if(tags.includes(g))add(key,(used.has(key)?1:0)+i*.01);});
   add(home,2);
   for(const [key,tags] of Object.entries(keyframes))if(tags.some(t=>VIDEO_LOOP_NEUTRAL.includes(t)))add(key,2);
   return [...out].map(([key,cost],i)=>({key,cost,bit:cost<2&&i<31?1<<i:0}));
 }
 function videoStateKeys(names,home,cues){
   const numbers=new Map(names.map((name,i)=>[name,i])),homeName=String(home);
   if(!numbers.has(homeName))numbers.set(homeName,numbers.size);
   // 時刻は 0 か、いずれかのアンカーの前後 3 秒以内。負の時刻も含めてキーの間隔を確保する。
   let limit=0;
   for(const {anchor} of cues)limit=Math.max(limit,Math.abs(anchor));
   const stride=Math.max(1_000_000,2*Math.ceil((limit+3)*1000)+4);
   // 10 進表記を数値に戻すときの誤差を 0.5ms 未満に抑え、合成後も安全整数に収める。
   if(stride<=2**42&&Number.isSafeInteger(stride*numbers.size)){
     return {
       baseOf:name=>numbers.get(String(name))*stride,
       millis:time=>{
         const fixed=time.toFixed(3),ms=Math.round(Number(fixed)*1000);
         // 負の側を 1 ずらし、旧キーで別だった "-0.000" にも固有の整数を割り当てる。
         return fixed[0]==='-'?ms-1:ms;
       },
     };
   }
   // ミリ秒や合成キーの整数精度を保てない場合だけ、旧表記ごとに時刻番号を割り当てる。
   const times=new Map();
   return {
     baseOf:name=>numbers.get(String(name)),
     millis:time=>{
       const fixed=time.toFixed(3);
       if(!times.has(fixed))times.set(fixed,times.size*numbers.size);
       return times.get(fixed);
     },
   };
 }
 function videoChain(graph,duration,cues,legacy=false){
   const {clips,home,keyframes}=graph;
   const names=Object.keys(keyframes);
   if(names.some(k=>!clips.some(c=>c.from===k&&c.to===k)))return null;
   const sorted=[...cues].sort((a,b)=>a.anchor-b.anchor),fills={},fillOf=k=>fills[k]??=fillers(clips,k,duration+4);
   const {baseOf,millis}=videoStateKeys(names,home,sorted);
   // この呼び出しの間、グラフは変わらないので、キーフレームとタグごとの道は1回だけ求める。
   const tagRoutes=new Map(),toTag=(at,gesture)=>{
     let byTag=tagRoutes.get(at);
     if(!byTag)tagRoutes.set(at,byTag=new Map());
     if(!byTag.has(gesture))byTag.set(gesture,videoRouteToTag(graph,at,gesture));
     return byTag.get(gesture);
   };
   let states=[{time:0,at:home,cost:0,steps:null}];
   for(const [i,cue] of sorted.entries()){
     const next=new Map(),keep=(key,state)=>{if(!next.has(key)||state.cost<next.get(key).cost)next.set(key,state);};
     const late=Math.min(VIDEO_FIT_LATE,lateFor(sorted,i,duration));
     // 着く時刻の候補（soonest を除く）とそのミリ秒キーは、このタグにつき1回だけ求める。
     const grid=[];
     for(let k=-Math.round(VIDEO_FIT_EARLY/VIDEO_FIT_STEP);k*VIDEO_FIT_STEP<=late+1e-9;k++){const t=cue.anchor+k*VIDEO_FIT_STEP;grid.push([t,millis(t)]);}
     for(const s of states){
       // 今の身ぶりのままでよいタグは数えない。行けない・間に合わない身ぶりは省ける（省くと高くつく）。
       const here=(keyframes[s.at]||[]).includes(cue.gesture),route=here?null:toTag(s.at,cue.gesture);
       const stay=baseOf(s.at)+millis(s.time),cost=s.cost+(here||!route?0:VIDEO_FIT_SKIP);
       if(!next.has(stay)||cost<next.get(stay).cost)next.set(stay,{...s,cost});
       if(!route)continue;
       const move=route.reduce((t,c)=>t+span(clips[c]),0),to=clips[route[route.length-1]].to,soonest=s.time+move/VIDEO_FIT_TRAVEL[1];
       const base=baseOf(to),times=soonest>cue.anchor-VIDEO_FIT_EARLY&&soonest<cue.anchor+late?[...grid,[soonest,millis(soonest)]]:grid;
       for(const [arrive,ms] of times){
         if(arrive<soonest-1e-9)continue;
         const timing=.2*Math.max(0,arrive-cue.anchor)**2+.5*Math.max(0,cue.anchor-arrive)**2,key=base+ms;
         // part.cost は 0 以上なので、s.cost+timing が既にある予定より安くなければ、どの並びも残らない（split を省く）。
         // 残っている予定の費用は下がるだけなので、一度そうなれば残りのしゃべり待ちも試さなくてよい。
         const floor=s.cost+timing;
         let had=next.get(key);
         for(const fill of fillOf(s.at)){
           if(had&&floor>=had.cost)break;
           const part=split(arrive-s.time,move,fill.span,legacy);
           // steps は前の予定とつないだ連結リスト（{step,prev}）。最後に配列へ並べ直す。
           if(part){
             keep(key,{time:arrive,at:to,cost:s.cost+part.cost+timing,
               steps:{step:{seq:fill.seq,wait:arrive-s.time-part.travel,route,travel:part.travel},prev:s.steps}});
             had=next.get(key);
           }
         }
       }
     }
     states=[...next.values()];
   }
   // 最後：正面のままなら話し終わりまでしゃべり待ちを等速で流す（途中で待機動画へ切り替わるので、動画の終わりまで延ばさない）。
   // 身ぶりにいるなら、話し終わりの後まで動き続けてから戻る。
   let best=null;
   // 戻り始めの候補（余韻の時間に入れる）。速さ 1.0 の整数回で入らないときの最後の手段にも使う。
   const target=duration+VIDEO_FIT_TAIL,[lo,hi]=VIDEO_FIT_TAILS.map(x=>duration+x),ends=[target];
   for(let x=lo;x<=hi+1e-9;x+=.05)ends.push(x);
   for(const s of states){
     if(s.at===home){if(!best||s.cost<best.cost)best={...s,last:null};continue;}
     // 足す費用はどれも 0 以上なので、s.cost が今の最良より安くなければ選ばれない。
     if(best&&s.cost>=best.cost)continue;
     const back=videoRoute(clips,s.at,home);
     if(!back)continue;
     const travel=back.reduce((t,c)=>t+span(clips[c]),0)/VIDEO_FIT_RETURN;
     let found=false;
     const take=(x,seq,cost)=>{
       if(!best||cost<best.cost)best={...s,cost,last:{seq,wait:x-s.time,route:back,travel}};
       found=true;
     };
     if(legacy){
       // 変更前と同じ最後の待ちの選び方（余韻の候補と VIDEO_FIT_LAST の順、費用も同じ）。
       for(const fill of fillOf(s.at)){
         const count=fill.span?ends.length+VIDEO_FIT_LAST.length:1;
         for(let n=0;n<count;n++){
           const x=fill.span?(n<ends.length?ends[n]:s.time+fill.span/VIDEO_FIT_LAST[n-ends.length]):s.time;
           const rate=fill.span?fill.span/(x-s.time):1;
           if(x<lo-1e-9||x>hi+1e-9)continue;
           if(fill.span&&!(x>s.time&&rate>=VIDEO_FIT_LAST[0]-1e-9&&rate<=VIDEO_FIT_LAST[1]+1e-9))continue;
           const extra=fill.span?(rate<VIDEO_LOOP_RATE_WIDE[0]-1e-9||rate>VIDEO_LOOP_RATE_WIDE[1]+1e-9?3:0):10;
           const cost=s.cost+extra+(fill.span?rateCost(rate):0)+40*(x-target)**2;
           if(!best||cost<best.cost)best={...s,cost,last:{seq:fill.seq,wait:x-s.time,route:back,travel}};
         }
       }
     }else{
       const [rlo,rhi]=VIDEO_LOOP_RATE;
       for(const fill of fillOf(s.at)){
         // しゃべり待ちを置かず、余韻の時間に着いたらすぐ戻る（他に収める並びが無いときだけ。高くつく）。
         if(!fill.span){
           if(s.time<lo-1e-9||s.time>hi+1e-9)continue;
           take(s.time,[],s.cost+10+TAIL_COST*(s.time-target)**2);
           continue;
         }
         // 整数回のしゃべり待ち（span）を速さ rate で流すと、戻り始めは x=s.time+span/rate。x を余韻の時間に入れる
         // rate の範囲を求め、1.0 で流したときの x と、余韻の目標に最も近い x を試す。
         const xLo=Math.max(lo,s.time+fill.span/rhi),xHi=Math.min(hi,s.time+fill.span/rlo);
         if(xLo>xHi+1e-9)continue;
         const clamp=x=>Math.max(xLo,Math.min(xHi,x));
         for(const x of new Set([clamp(s.time+fill.span),clamp(target)])){
           const rate=fill.span/(x-s.time);
           if(x<=s.time||rate<rlo-1e-9||rate>rhi+1e-9)continue;
           take(x,fill.seq,s.cost+loopRateCost(rate)+TAIL_COST*(x-target)**2);
         }
       }
       // 1.0（VIDEO_LOOP_RATE）で余韻の時間に収まる並びがこの身ぶりに無いときだけ、旧来の範囲まで速さを変えて収める。
       // 身ぶりを落とさず、話し終わりからの戻り始め（余韻）の長さも変えないための最後の手段（高くつく）。
       if(!found){
         for(const fill of fillOf(s.at)){
           if(!fill.span)continue;
           for(const x of ends){
             const rate=fill.span/(x-s.time);
             if(x<=s.time||rate<VIDEO_FIT_LAST[0]-1e-9||rate>VIDEO_FIT_LAST[1]+1e-9)continue;
             take(x,fill.seq,s.cost+5+rateCost(rate)+TAIL_COST*(x-target)**2);
           }
         }
       }
     }
   }
   if(!best)return null;
   // 区間（動画1本ずつ）にして、速さの境目をならす。
   const pieces=[];
   const steps=[];
   for(let node=best.steps;node;node=node.prev)steps.push(node.step);
   steps.reverse();
   if(best.last)steps.push(best.last);
   const candidates=[...new Set(cues.flatMap(c=>Array.isArray(c.candidates)?c.candidates:[]))],used=new Set();
   const arrivals=steps.map(step=>clips[step.route[step.route.length-1]].to);
   let at=home;
   steps.forEach((step,k)=>{
     const upcoming=arrivals[k];
     let seq=step.seq,fill=null;
     if(seq.length>VIDEO_LOOP_REPEAT_MAX){
       fill=variedWait(clips,at,step.wait,detourChoices(graph,candidates,used,at,new Set(arrivals.slice(k)),upcoming),
         {legacy,range:legacy&&k===steps.length-1?VIDEO_FIT_LAST:VIDEO_LOOP_RATE_WIDE});
       if(fill)seq=fill.seq;
       for(const i of seq)used.add(clips[i].to);
     }
     const total=seqSpan(clips,seq);
     // 行って戻る道では、しゃべり待ちを 1.0 倍（loopRate）で流し、移る動画（travelRate）で端数を吸収する。
     // 旧来の等速（uniform）や、置き換えられなかった元の並びは、使う範囲に比例して時間を分ける。
     for(const i of seq){
       const d=span(clips[i]);
       const time=fill?d/(clips[i].from===clips[i].to?fill.loopRate??fill.uniform:fill.travelRate??fill.uniform):step.wait*d/total;
       pieces.push({clip:i,distance:d,time});
     }
     const move=step.route.reduce((t,c)=>t+span(clips[c]),0);
     for(const i of step.route)pieces.push({clip:i,distance:span(clips[i]),time:step.travel*span(clips[i])/move});
     at=upcoming;used.add(upcoming);
   });
   if(!best.last){
     let t=best.time,k=0;const order=ownLoops(clips,home);
     // 話し終わりで待機動画へ切り替わるので、行って戻る道は話し終わりまでに戻りきり、残りを等速のしゃべり待ちで埋める。
     const cap=Array.from({length:VIDEO_LOOP_REPEAT_MAX},(_,i)=>span(clips[order[i%order.length]])).reduce((a,b)=>a+b,0);
     if(duration-t>cap+1e-9){
       const spare=variedWait(clips,home,duration-t,detourChoices(graph,candidates,used,home,new Set()),{idle:true,cap});
       for(const i of spare?.seq??[]){pieces.push({clip:i,distance:span(clips[i]),time:span(clips[i])});t+=span(clips[i]);}
     }
     while(t<duration-1e-9){const i=order[k++%order.length],d=Math.min(span(clips[i]),duration-t);pieces.push({clip:i,distance:d,time:d});t+=d;}
   }
   const segments=[];let t=0;
   const rateOf=p=>p.distance/p.time;
   const loop=pieces.map(p=>clips[p.clip].from===clips[p.clip].to);
   // 境目の速さ：しゃべり待ち（同じキーフレームに戻る動画）に接する境目は、しゃべり待ちの速さに合わせる。
   // 加減速は移る動画の中で済ませるので、しゃべり待ちは端から端まで同じ速さ（1.0 倍など）で流れる。
   const seam=legacy
     ?(a,b)=>(rateOf(pieces[a])+rateOf(pieces[b]))/2
     :(a,b)=>loop[a]&&loop[b]?(rateOf(pieces[a])+rateOf(pieces[b]))/2:loop[a]?rateOf(pieces[a]):loop[b]?rateOf(pieces[b]):(rateOf(pieces[a])+rateOf(pieces[b]))/2;
   pieces.forEach((p,k)=>{
     const from=k?seam(k-1,k):1,to=k<pieces.length-1?seam(k,k+1):1;
     segments.push(eased(p.clip,t,t+p.time,clips[p.clip].in??0,p.distance,from,to));t+=p.time;
   });
   return segments;
 }
 // 1回の発話の、話し始めの遅れ lead と動画の予定（予定の時刻 0 は音声の lead 秒前）。
 // 遅らせても身ぶりがすべて省かれたなら、遅らせる意味がないので、遅らせずに元の長さで立て直す。
 function videoSpeech(graph,cues,duration){
   const lead=videoLead(graph,cues,duration);
   if(lead>0){
     const plan=videoPlan(graph,duration+lead,cues.map(c=>({...c,anchor:c.anchor+lead})));
     if(plan.some(s=>graph.clips[s.clip].to!==graph.home))return {lead,plan:videoSlots(plan)};
   }
   return {lead:0,plan:videoSlots(videoPlan(graph,duration,cues))};
 }
 // 動画ごとに再生器を2つ持ち、同じ動画の k 回目の使用は再生器 k%2 で流す（slot）。
 // 続けて同じ動画を使っても、流している間にもう一方を次の位置へ合わせておけるため。
 function videoSlots(segments){
   const uses=new Map();
   return segments.map(s=>{const k=uses.get(s.clip)??0;uses.set(s.clip,k+1);return {...s,slot:k%2};});
 }
 // after 秒より後に始まる区間の、再生器ごとに次に使う位置（切り替えの瞬間に飛ぶと待たされるので、前もって合わせておく）。
 // 前の発話で最後まで流した再生器もあるので、頭から使う区間も含める。止めるコマは除く。
 // until を渡すと、その時刻より後に始まる区間は含めない（長い発話で、先の区間まで一度に読み始めないため）。
 function videoPreseeks(segments,after=-Infinity,until=Infinity){
   const seen=new Set(),out=[];
   for(const s of segments){
     const key=s.clip+'/'+(s.slot??0);
     if(s.hold||s.start<=after||s.start>until||seen.has(key))continue;
     seen.add(key);out.push({clip:s.clip,slot:s.slot??0,offset:s.offset});
   }
   return out;
 }
 // 動画がまだ使う範囲（in）より前のコマにいて、予定は範囲に入っているか（ずれが小さくても飛ぶ必要がある）。
 function videoSkipsIn(clip,current,target){
   return clip.in!==undefined&&target>=clip.in-1e-9&&current<clip.in-1/(clip.fps||24);
 }
 // 流している動画の新しいコマが描けなかった時間を追う（stall={since,ended}。since は描けなくなった時刻）。描けたとき、
 // または止めている間（hold）に戻し、VIDEO_STALL 秒より長く止まっていたら ended にその秒数を入れる（原因を調べるための記録用）。
 const VIDEO_STALL=.2;
 function videoStall(stall,{now,drawn,playing}){
   if(!drawn&&playing)return {since:stall?.since??now,ended:0};
   const since=stall?.since;
   return {since:null,ended:since!=null&&now-since>VIDEO_STALL?now-since:0};
 }
 // 読み込み済みの範囲 buffered（TimeRanges）のうち、位置 t を含む範囲の先に残っている秒数（含む範囲がなければ 0）。
 function bufferedAhead(buffered,t){
   for(let i=0;i<(buffered?.length??0);i++)if(buffered.start(i)<=t&&t<=buffered.end(i))return buffered.end(i)-t;
   return 0;
 }
 // 止まっている間の再生器の様子を、最も悪いときの値にまとめる（原因を調べる記録用）。sample={rate,ready,ahead,paused}。
 function stallProbe(probe,sample){
   if(!probe)return {...sample};
   return {rate:Math.max(probe.rate,sample.rate),ready:Math.min(probe.ready,sample.ready),ahead:Math.min(probe.ahead,sample.ahead),paused:probe.paused||sample.paused};
 }
 // 止まりの記録に添える、止まる前 TRACE_SPAN 秒の様子（原因を調べるため。再生は変えない）。時刻は終わり end からの相対秒。
 // traceRows: 描画ごとの再生器の様子 → [相対秒, currentTime, 予定の位置, readyState, 速さ, 印]（印は seeking 1・paused 2・描けた 4 の和）。
 // markRows : その間にページがしたこと → [相対秒, 種類, 値]。種類は 1 頭出し（本数）・2 切り替え（動画の番号）・3 遅れによる seek（遅れ秒）・
 //            4 重い処理（longtask のミリ秒）・5 waiting・6 動画要素を作った・8 音声が終わり待機へ戻り始めた。
 // 行は直近 TRACE_ROWS 行まで（リフレッシュレートの高い画面でも、サーバーの上限 256 行に収める）。
 const TRACE_SPAN=2,TRACE_ROWS=240;
 const round3=x=>Math.round(x*1000)/1000||0;
 function traceRows(samples,end){
   return samples.filter(s=>s.at>=end-TRACE_SPAN).slice(-TRACE_ROWS).map(s=>[round3(s.at-end),round3(s.cur),round3(s.planned),s.ready,round3(s.rate),(s.seeking?1:0)+(s.paused?2:0)+(s.drawn?4:0)]);
 }
 function markRows(marks,end){
   return marks.filter(m=>m.at>=end-TRACE_SPAN&&m.at<=end).map(m=>[round3(m.at-end),m.kind,round3(m.value)]);
 }
 // 映像の乱れの記録（原因を調べるため。再生は変えない）。同じ種類・同じ動画の出来事が VIDEO_EVENT_MERGE 秒以内に
 // 続いたら1件にまとめて（最大の秒数・回数・最初と最後の時刻）、直近 VIDEO_EVENT_LOG 件だけ残す。now は秒。
 const VIDEO_EVENT_LOG=20,VIDEO_EVENT_MERGE=1,VIDEO_LAG=.2;
 function videoEventLog(log,event,now){
   const last=log.at(-1);
   if(last&&last.type===event.type&&last.clip===event.clip&&now-last.last<=VIDEO_EVENT_MERGE)
     return [...log.slice(0,-1),{...last,...event,seconds:Math.max(last.seconds,event.seconds),count:last.count+1,last:now}];
   return [...log,{...event,count:1,first:now,last:now}].slice(-VIDEO_EVENT_LOG);
 }
 // 切り替えの直前に流していた動画が、同じ発話（plan が同じ）の予定位置 previous.time より何秒遅れていたか。
 // 止めている間・発話の間・最初の切り替えと、VIDEO_LAG 秒以下の遅れは 0。
 function switchLag(previous,current,plan){
   const lag=previous&&!previous.hold&&previous.plan===plan?previous.time-current:0;
   return lag>VIDEO_LAG?lag:0;
 }
 // 同じ発話 speech の中で、描画の間が VIDEO_LAG 秒を超えて空いたら gap にその秒数を入れる（発話の間は 0）。
 function renderGap(previous,{now,speech}){
   const gap=previous?.speech===speech?now-previous.at:0;
   return {at:now,speech,gap:gap>VIDEO_LAG?gap:0};
 }
 // 表示コマの遅れ（requestVideoFrameCallback の mediaTime が currentTime より遅れる）の判定。currentTime が進んでも
 // 絵が進まない止まりは、既存の stalls・seek では見つからない。watch={mediaTime,at,seen,reported}：最後に知らされたコマの時刻と
 // その時刻（秒）、この再生器で知らせが来たことがあるか（非対応・描かれない再生器では知らせない）、知らせ済みの遅れ。
 // 遅れが FRAME_LAG 秒に達したときと、そこから FRAME_LAG_STEP 秒悪化するごとに lag を返す。stalled は知らせが止まっているとき。
 const FRAME_LAG=.2,FRAME_LAG_STEP=.5,FRAME_READ_INTERVAL=.05;
 // 体の絵と口の位置に使う動画の時刻。見張り中の再生器（watch.element）に、見張りを始めてから表示コマの知らせ（fresh）が
 // 来ていて、FRAME_LAG 秒以内に新しい知らせがあればそのコマの時刻（mediaTime）。それ以外（非対応・止めている間・
 // シークや切り替えの直後）は currentTime。
 // 知らせが FRAME_LAG 秒より長く止まったのに再生時刻だけ進むときは、絵が止まったまま口だけ動かないよう、
 // readFrame（videoFrameTime）で実際に描かれるコマの時刻を読む。通知が途切れている間だけ50ms間隔で再確認し、
 // その間は体と口座標に同じ時刻を使う。読めなければ currentTime。
 function shownTime(watch,element,now,readFrame){
   if(!watch||watch.element!==element||!watch.fresh)return element.currentTime;
   if(now-watch.at<=FRAME_LAG)return watch.mediaTime;
   const current=element.currentTime;
   if(current<=watch.mediaTime||!readFrame)return current;
   if(watch.readAt==null||now-watch.readAt>=FRAME_READ_INTERVAL){
     watch.readAt=now;
     watch.readTime=readFrame(element);
   }
   return Number.isFinite(watch.readTime)?watch.readTime:current;
 }
 // 再生器に今ある絵のコマの時刻（秒）。VideoFrame がない・読めないときは null。作った VideoFrame は必ず閉じる。
 function videoFrameTime(element,Frame=globalThis.VideoFrame){
   if(typeof Frame!=='function')return null;
   let frame=null;
   try{frame=new Frame(element);const t=frame.timestamp/1e6;return Number.isFinite(t)?t:null;}
   catch{return null;}
   finally{try{frame?.close();}catch{}}
 }
 // 口の絵の描き順 [[形,不透明度]]。前の口と同じ絵（same）なら重ねず1回だけ描く（同じ絵の半透明の二重描画で濃さが揺れないように）。
 function mouthDraws(previous,mouth,mix,same){
   return mix<1&&!same?[[previous,1],[mouth,mix]]:[[mouth,1]];
 }
 function frameLag(watch,{now,current}){
   const behind=current-watch.mediaTime;
   if(!watch.seen||behind<FRAME_LAG)return {lag:0,stalled:false,reported:0};
   const report=behind>=(watch.reported?watch.reported+FRAME_LAG_STEP:FRAME_LAG);
   return {lag:report?behind:0,stalled:now-watch.at>FRAME_LAG,reported:report?behind:watch.reported};
 }
 // 音声が終わった後の、待機（home）へ戻る最後の区間（止めない区間）なら {done}、それ以外は null。
 // done は予定の終わりに達したか。この区間では再生器が遅れても前へ大きく飛ばず、終わりで最大 HOME_GRACE 秒だけ追いつくのを待つ。
 const HOME_GRACE=.5;
 function homeReturn(graph,plan,at,audioEnded){
   const last=plan[plan.length-1];
   if(!audioEnded||!last||last.hold||graph.clips[last.clip].to!==graph.home||at<last.start)return null;
   return {done:at>=last.end};
 }
 // 流している再生器を予定の位置へ飛ばすか。ずれ drift（予定−実際）が limit 秒を超えたら飛ぶが、戻りの区間（homing）で
 // 遅れているときは飛ばない（飛ぶ間は絵が止まるため。速さの補正で追いつく）。使う範囲より前にいる（skips）なら必ず飛ぶ。
 function videoSeek(drift,{homing,skips},limit){
   return !!skips||(Math.abs(drift)>limit&&!(homing&&drift>0));
 }
 // 流している再生器をどこへ飛ばすか（飛ばないなら null）。time は予定の位置、cost はこの再生器の直近の seek の所要秒（未計測は null）、
 // since は drift 起因の seek を終えてからの秒（まだなら null）。drift 起因の seek は所要時間ぶん先（[0, limit] に収め、out か duration まで）へ飛ぶ
 // （飛ぶ間にも予定は進み、着いたときにまた limit ほど遅れて次の seek を呼ぶ連鎖を断つため）。終えてから cooldown 秒は、
 // |drift|<=2*limit なら飛ばずに速さの補正で追う。skips の seek は従来どおり予定の位置へ（drift:false）。
 function videoSeekPlan(drift,{homing,skips,time,clip,cost,since},limit,cooldown){
   if(skips)return {time,drift:false};
   if(!videoSeek(drift,{homing,skips:false},limit))return null;
   if(since!=null&&since<cooldown&&Math.abs(drift)<=2*limit)return null;
   const lead=Math.max(0,Math.min(limit,cost||0));
   return {time:Math.max(time,Math.min(time+lead,clip?.out??clip?.duration??Infinity)),drift:true};
 }
 // サーバーへ送る映像の記録の1行（server.py の video_diag）。at は発生時刻（UNIXミリ秒）。文章や音声は入れない。
 function videoDiag(kind,run,fields,now){
   const {type,...rest}=fields;
   return {type:'video_diag',at:now,kind,run,...rest};
 }
 // 発話の予定で使う動画のファイル名（重複なし、出る順）。
 function planClips(graph,plan){
   return [...new Set((plan??[]).map(s=>graph?.clips?.[s.clip]?.file).filter(Boolean))];
 }
// 予定の時刻 t に出す動画と、その中の時刻・速さ。
function videoAt(segments,t){
  let s;
  for(let i=0;i<segments.length;i++)if(t<segments[i].end){s=segments[i];break;}
  s=s||segments[segments.length-1];
  const rate=s.rate??1;
  if(s.ease){const {time,rate:now}=easedAt(s,Math.max(0,Math.min(t,s.end)-s.start));return {clip:s.clip,slot:s.slot??0,time:s.offset+time,hold:false,rate:now};}
  return {clip:s.clip,slot:s.slot??0,time:s.hold?s.offset:s.offset+Math.max(0,Math.min(t,s.end)-s.start)*rate,hold:!!s.hold,rate};
}
// 表示中のコマ（動画の中の時刻 time）が、予定のどの瞬間のコマか（予定の時刻）。
// 予定の時刻 at のときのコマは動画の中の時刻 shown.time なので、その差をその瞬間の速さで予定の秒に直して引く
// （コマ1つ分の差なので、加減速の区間でも誤差は無視できる）。予定の時刻の物差しは「音声の位置＋lead」。
function planTimeAt(shown,at,time){
  const rate=shown?.rate??1;
  return at-(shown.time-time)/(rate>0?rate:1);
}
// 加減速する区間の、始めから u 秒の時点の速さと、それまでに進んだ動画の中の秒（速さの積分）。
function easedAt(s,u){
   const {from,to,time:a}=s.ease,rate=s.rate,length=s.end-s.start,head=(from+rate)/2*a;
   if(u<a)return {rate:from+(rate-from)*u/a,time:from*u+(rate-from)*u*u/(2*a)};
   if(u<=length-a)return {rate,time:head+rate*(u-a)};
   const v=u-(length-a);
   return {rate:rate+(to-rate)*v/a,time:head+rate*(length-2*a)+rate*v+(to-rate)*v*v/(2*a)};
 }
 // ---- 動画の上の顔と胸の動き ----
 // あごの開き（0〜1）：口の形ごとの開き × 声の開き幅。コマの間は二項フィルター（前後3コマ）で中心をそろえてならし、音声とずらさない。
 const JAW={a:1,o:.8,e:.6,u:.45,i:.4,half:.35,closed:0};
 // 同じ絵で出す口の形は、あごの開きも代表の形（MOUTH_ORDER で先の形）にそろえる。alias={形:代表の形}（mouthAliases）。
 const MOUTH_ORDER=['a','i','e','u','o','half'];
 function mouthAliases(mouths){
   const alias={};
   for(const shape of MOUTH_ORDER){
     const first=MOUTH_ORDER.find(s=>mouths?.[s]&&mouths[s]===mouths[shape]);
     if(first&&first!==shape)alias[shape]=first;
   }
   return alias;
 }
 function jawTrack(shapes,openings,alias={}){
   const raw=shapes.map((shape,i)=>(JAW[alias[shape]??shape]??0)*Math.min(1,openings?.[i]??1));
   // 1コマだけの閉じ（isBlip）は口と同じく浅く閉じる（前後の平均を MOUTH_BLIP_DIP だけ下げる）。
   let jaw=raw.map((v,i)=>isBlip(shapes,i)?(raw[i-1]+raw[i+1])/2*(1-MOUTH_BLIP_DIP):v);
   for(let pass=0;pass<3;pass++)jaw=jaw.map((v,i)=>(jaw[Math.max(0,i-1)]+2*v+jaw[Math.min(jaw.length-1,i+1)])/4);
   return jaw;
 }
 function jawAt(jaw,position){
   if(!jaw?.length||!(position>=0))return 0;
   const f=Math.min(jaw.length-1,Math.max(0,position*SHAPE_RATE-.5)),i=Math.floor(f),next=jaw[Math.min(i+1,jaw.length-1)];
   return jaw[i]+(next-jaw[i])*(f-i);
 }
 // 胸の呼吸：服の中だけを上下させる量（画素）。予定の始めから MOTION_IN 秒で大きくし、終わりの MOTION_OUT 秒前から小さくして、
 // 待機動画と切り替わる瞬間は動画のままの絵にする。
 const VIDEO_BREATH_PX=1.2;
 function videoBreath(t,end){
   const amount=Math.max(0,Math.min(1,t/MOTION_IN,(end-t)/MOTION_OUT));
   return VIDEO_BREATH_PX*amount*(1-Math.cos(2*Math.PI*t/BREATH_PERIOD))/2;
 }
 // 口の位置（mouthPoseAt）から、口の枠の中心を原点とする位置 (u, v)（基準の絵の画素）を、画面の位置にする。
 function faceSpot(pose,u,v){
   const r=pose.angle*Math.PI/180,c=Math.cos(r)*pose.scale,s=Math.sin(r)*pose.scale;
   return {x:pose.x+c*u-s*v,y:pose.y+s*u+c*v};
 }
 // あご・胸が手で隠れていない度合い（0〜1）。tools/face_regions.py が動画のコマごとに測った 0〜9 の文字列から引く。
 // 測っていない動画は動かさない（0）。
 function faceWeights(clip,time){
   const at=text=>{
     if(!text?.length)return 0;
     const f=Math.min(text.length-1,Math.max(0,time*(clip.fps||24))),i=Math.floor(f),a=+text[i],b=+text[Math.min(i+1,text.length-1)];
     return (a+(b-a)*(f-i))/9;
   };
   return {chin:at(clip.face?.chin),chest:at(clip.face?.chest)};
 }
 const api={TRACE_SPAN,traceRows,markRows,bufferedAhead,stallProbe,videoFrameTime,mouthDraws,shownTime,smoothOpenings,mouthAliases,videoDiag,planClips,HOME_GRACE,homeReturn,videoSeek,videoSeekPlan,FRAME_LAG,FRAME_LAG_STEP,frameLag,VIDEO_STALL,videoStall,VIDEO_EVENT_LOG,VIDEO_EVENT_MERGE,VIDEO_LAG,videoEventLog,switchLag,renderGap,VIDEO_LOOP_REPEAT_MAX,VIDEO_LOOP_NEUTRAL,videoRoute,videoPlan,videoAt,planTimeAt,videoLead,videoSpeech,videoPreseeks,videoSlots,videoSkipsIn,jawTrack,jawAt,videoBreath,faceSpot,faceWeights,VIDEO_BREATH_PX,VIDEO_FIT_TAILS,VIDEO_FIT_LOOP,VIDEO_LOOP_RATE,VIDEO_FIT_TRAVEL,VIDEO_FIT_EARLY,VIDEO_FIT_LATE,VIDEO_FIT_RETURN,VIDEO_FIT_TAIL,VIDEO_FIT_EASE,VIDEO_FIT_RATE,VIDEO_FIT_LAST,VIDEO_LATE,VIDEO_HOP,VIDEO_RATE_MAX,VIDEO_LEAD_MAX,VIDEO_SETTLE,mouthPoseAt,mouthMatrix,mouthMixAt,mouthState,audioDelay,MOUTH_FADE,breathAt,bodyMotion,gazeTimeline,gazeAt,mouthLevels,mouthAt,vowelOf,mouthTrack,videoMouthTrack,articulate,openingAt,mouthShapes,smoothShapes,settleSmallMouths,shapeAt,gestureLead,poseAt,blinkAt,eyesAt,timelineAt,phrases,poseTimeline,avatarOpacity,
   MOUTH_RATE,SHAPE_RATE,GESTURE_LEAD,GESTURE_HOLD,LAYER_FADE,IN_SECONDS,FADE_SECONDS};
 if(typeof module!=='undefined')module.exports=api;else root.AITuberAvatarCore=api;
})(typeof globalThis!=='undefined'?globalThis:this);
