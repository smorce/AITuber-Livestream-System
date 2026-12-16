const {test}=require('node:test');
const assert=require('node:assert/strict');
const {poseTimeline,gazeTimeline,gazeAt,bodyMotion,IN_SECONDS,LAYER_FADE}=require('../web/avatar-core.js');

const levels=(...runs)=>runs.flatMap(([level,n])=>Array(n).fill(level));
const nameAt=(tl,t)=>tl.filter(e=>e.start<=t).at(-1).name;

test('中割のコマと重ね合わせは同じ長さ（重ね終わる前に次のコマへ移らない）',()=>{
 assert.equal(IN_SECONDS,.15);
 assert.equal(LAYER_FADE,IN_SECONDS);
});

test('中割のある姿勢から別の姿勢へは、今の姿勢の中割 → 次の姿勢の中割 → 次の姿勢 と移る',()=>{
 const poses={neutral:{},deny:{in:'deny_in'},deny_in:{},palm_up:{in:'palm_up_in'},palm_up_in:{},tilt_left:{}};
 const lv=levels(['open',36]);
 const tl=poseTimeline(lv,3,{poses,tags:{deny:['deny'],palm_up:['palm_up']},calm:['neutral'],cues:[{gesture:'deny',anchor:.3},{gesture:'palm_up',anchor:1.5}]});
 const t=1.5-.2;
 assert.equal(nameAt(tl,t-IN_SECONDS-.01),'deny');
 assert.equal(nameAt(tl,t-IN_SECONDS),'deny_in');// 今の姿勢から戻り始めるのは、次の姿勢の中割より1コマ前
 assert.equal(nameAt(tl,t),'palm_up_in');
 assert.equal(nameAt(tl,t+IN_SECONDS),'palm_up');
});

test('目線：話し始めの1秒と終わりの0.5秒はカメラを見る。話の区切りではちらっと外し、区切りが来る前にカメラへ戻る',()=>{
 // 0〜2秒 声、2〜3秒 無音、3〜12秒 声
 const lv=levels(['open',24],['closed',12],['open',108]);
 for(const seed of [0,1,2,3]){
  const gaze=gazeTimeline(lv,12,seed);
  for(let t=0;t<1;t+=.05)assert.equal(gazeAt(gaze,t),'camera');
  for(let t=11.5;t<12.5;t+=.05)assert.equal(gazeAt(gaze,t),'camera');
  assert.ok(gaze.some(g=>g.start>=2&&g.end<=3),'区切りで目線を外していない');
  for(const g of gaze){
   assert.ok(['left','right','down'].includes(g.dir));
   assert.ok(g.end-g.start>=.3&&g.end-g.start<=1.0,`${g.start}〜${g.end}`);
  }
  // 長く話している間（3〜11.5秒）も、ときどき外す
  assert.ok(gaze.some(g=>g.start>3),'長い話の途中で目線を外していない');
 }
 const dirs=new Set([0,1,2,3,4,5].flatMap(seed=>gazeTimeline(lv,12,seed).map(g=>g.dir)));
 assert.ok(dirs.size>=2,'目線の向きが変わらない');
});

test('体の揺れと呼吸は、話し始めから少しずつ大きくなり、話し終わる前に止まる（待機動画との切り替えで跳ばない）',()=>{
 const still={scale:1,angle:0};
 assert.deepEqual(bodyMotion(5,-.1,4),still);
 assert.deepEqual(bodyMotion(5,4,4),still);
 assert.deepEqual(bodyMotion(5,3.9,4),still);
 let maxAngle=0,maxScale=1;
 for(let now=0;now<20;now+=.05){
  const m=bodyMotion(now,2,10);
  maxAngle=Math.max(maxAngle,Math.abs(m.angle));maxScale=Math.max(maxScale,m.scale);
  assert.ok(m.scale>=1&&m.scale<=1.006);
  assert.ok(Math.abs(m.angle)<=.8);
 }
 assert.ok(maxAngle>.7&&maxScale>1.005,'揺れや呼吸が小さすぎる（画面で分かる大きさ：頭の位置で数px）');
 const early=bodyMotion(1.825,.2,10),full=bodyMotion(1.825,2,10);
 assert.ok(Math.abs(early.angle)<Math.abs(full.angle));
});

test('姿勢の重ね合わせはS字（始めと終わりがゆっくり）',()=>{
 const {timelineAt}=require('../web/avatar-core.js');
 const tl=[{name:'a',start:-Infinity},{name:'b',start:1}];
 assert.ok(timelineAt(tl,1+LAYER_FADE/4).mix<.2);
 assert.ok(Math.abs(timelineAt(tl,1+LAYER_FADE/2).mix-.5)<1e-9);
 assert.ok(timelineAt(tl,1+LAYER_FADE*3/4).mix>.8);
});

test('口の形が変わるときは MOUTH_FADE 秒だけ前の口と重ねる',()=>{
 const {mouthMixAt,MOUTH_FADE,SHAPE_RATE}=require('../web/avatar-core.js');
 const shapes=['closed','a','a','i'];
 assert.ok(MOUTH_FADE>0&&MOUTH_FADE<1/SHAPE_RATE);
 assert.deepEqual(mouthMixAt(shapes,1/SHAPE_RATE+MOUTH_FADE+.001),{mouth:'a',previous:'a',mix:1});
 const m=mouthMixAt(shapes,1/SHAPE_RATE+MOUTH_FADE/2);
 assert.equal(m.mouth,'a');assert.equal(m.previous,'closed');assert.ok(m.mix>0&&m.mix<1);
 assert.deepEqual(mouthMixAt(shapes,2/SHAPE_RATE+.001),{mouth:'a',previous:'a',mix:1});// 同じ形が続くところは重ねない
 assert.deepEqual(mouthMixAt(shapes,-1),{mouth:'closed',previous:'closed',mix:1});
});

test('動画の身ぶりが先行しても口は音声の再生時刻で切り替わる',()=>{
 const fs=require('node:fs'),vm=require('node:vm');
 const scope={window:{},AITuberAvatarCore:require('../web/avatar-core.js')};
 vm.runInNewContext(fs.readFileSync(require.resolve('../web/avatar-player.js'),'utf8'),scope);
 const {frameState}=scope.window.AITuberAvatarPlayer;
 const item={character:{video:{graph:{home:'正面',clips:[{from:'正面',to:'正面'}]}}},speech:{duration:3/24,lead:.2,shapes:['a','closed','i'],
  plan:[{clip:0,start:0,end:1,offset:0}]}};
 const mouth=t=>frameState(item,t,0).mouth;
 assert.equal(mouth(-.01),'closed');
 assert.equal(mouth(.03),'a');
 assert.equal(mouth(.07),'closed');
 assert.equal(mouth(.115),'i');
 assert.equal(mouth(.13),'closed');
});

// 体の映像の再生器（表示コマの知らせ）と、口の形の時刻の対応。
function videoScope(){
 const fs=require('node:fs'),vm=require('node:vm');
 const scope={window:{},AITuberAvatarCore:require('../web/avatar-core.js')};
 vm.runInNewContext(fs.readFileSync(require.resolve('../web/avatar-player.js'),'utf8'),scope);
 return scope.window.AITuberAvatarPlayer;
}
// 1/24 秒ごとの口：0〜23 コマ目が「あ」、24〜47 コマ目が「い」、48 コマ目から閉じる（全体で 2 秒）。
function videoItem({mediaTime,watch=true,plan}={}){
 const shapes=Array.from({length:96},(_,i)=>i<24?'a':i<48?'i':'closed');
 const element={id:'e',currentTime:1.01};
 const video={graph:{home:'正面',clips:[{from:'正面',to:'正面',elements:[element]}]},rest:0,active:element,
   frameWatch:watch?{element,mediaTime,at:1,seen:true,fresh:true}:null};
 return {character:{video},speech:{duration:2,lead:0,mouthLead:0,shapes,openings:shapes.map(()=>1),jaw:shapes.map(()=>0),
   plan:plan??[{clip:0,slot:0,offset:0,start:0,end:2,hold:false,rate:1}]}};
}

test('動画の口は、音声の時計ではなく、実際に映っているコマ（表示コマの知らせの時刻）に合わせる',()=>{
 const {frameState}=videoScope();
 // 音声は 1.01 秒（24 コマ目＝い）だが、映っているコマは 0.91 秒（21 コマ目＝あ）。口は映っている絵に合わせる。
 assert.equal(frameState(videoItem({mediaTime:.91}),1.01,1).mouth,'a');
 assert.equal(frameState(videoItem({mediaTime:1.01}),1.01,1).mouth,'i');
 // 映っているコマが音声より先のときは、口を音より先に出さない（音声は 0.99 秒＝あ、コマは 1.11 秒＝い）。
 assert.equal(frameState(videoItem({mediaTime:1.11}),.99,1).mouth,'a');
 // 知らせが無い（非対応・見張りの外）ときは、従来どおり音声の位置で決める。
 assert.equal(frameState(videoItem({watch:false}),1.01,1).mouth,'i');
});

test('動画を止めている間（hold）は体が動かないので、口は音声の位置のまま動かす',()=>{
 const {frameState}=videoScope();
 const plan=[{clip:0,slot:0,offset:0,start:0,end:1,hold:false,rate:1},
   {clip:0,slot:0,offset:0,start:1,end:2,hold:true}];
 // 映っているコマは 0.5 秒（あ）で止まっているが、音声は 1.5 秒（い）。止めている間は口だけ音声に合わせる。
 assert.equal(frameState(videoItem({mediaTime:.5,plan}),1.5,1.5).mouth,'i');
});

test('動画の口は先行（mouth_lead）させない。静止画の口だけ従来どおり先に出す',()=>{
 const fs=require('node:fs'),vm=require('node:vm');
 const core=require('../web/avatar-core.js');
 const element=()=>({currentTime:0,paused:true,readyState:0,addEventListener(){},removeAttribute(){},load(){},play(){return Promise.resolve();},pause(){}});
 const scope={window:{},AITuberAvatarCore:core,document:{createElement:element},performance:{now:()=>0}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../web/avatar-player.js'),'utf8'),scope);
 const player=scope.window.AITuberAvatarPlayer;
 const audio={duration:2,sampleRate:8000,numberOfChannels:1,getChannelData:()=>new Float32Array(16000)};
 const graph={home:'正面',keyframes:{正面:[]},clips:[{from:'正面',to:'正面',duration:2}],mouths:{}};
 const video=player.speech({video:{graph,mouths:{},tags:{},rest:0,active:null,loaded:[]}},[],audio,.05);
 assert.equal(video.mouthLead,0);
 // 音声の遅らせも、身ぶりの先行（lead）だけで足りる。
 assert.equal(core.audioDelay(video),video.lead);
 const still=player.speech({poses:{neutral:{}},tags:{},calm:['neutral']},[],audio,.05);
 assert.equal(still.mouthLead,.05);
 assert.equal(core.audioDelay(still),Math.max(still.lead,.05));
});
