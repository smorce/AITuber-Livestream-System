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
