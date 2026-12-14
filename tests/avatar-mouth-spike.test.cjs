const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mouthPoseAt}=require('../web/avatar-core.js');

const close=(a,b,eps=1e-9)=>Math.abs(a-b)<eps;
const pose=(track,i)=>mouthPoseAt(track,i/track.fps);

test('追跡の1〜2コマだけの跳ね（口の位置・角度・倍率）は、前後のコマに合わせる',()=>{
 // 笑顔→腕組み 105〜106、考える→意気込み 149 と同じ形の外れ値。
 const frames=Array.from({length:12},(_,i)=>[236+.05*i,211,2,.95]);
 frames[5]=[237.5,209.5,.5,.99];frames[6]=[237.4,209.6,.5,.99];frames[9]=[236.5,209.3,1.5,1];
 const track={fps:96,frames};
 for(const i of [5,6,9]){
  const p=pose(track,i);
  // 置きかえるのは近くのコマの値なので、動いている x は1コマ分（0.05 画素）の差まで。
  assert.ok(close(p.x,236+.05*i,.11)&&close(p.y,211)&&close(p.angle,2)&&close(p.scale,.95),`${i}: ${JSON.stringify(p)}`);
 }
});

test('等速の動き・最初と最後のコマ・範囲外の時刻・コマの間は今までどおり（遅れない）',()=>{
 const frames=Array.from({length:10},(_,i)=>[100+2*i,200-i,i,1+.01*i]),track={fps:96,frames};
 for(let i=0;i<10;i++)assert.deepEqual(pose(track,i),{x:100+2*i,y:200-i,angle:i,scale:1+.01*i});
 const half=mouthPoseAt(track,4.5/96);
 assert.ok(close(half.x,109)&&close(half.y,195.5));
 assert.deepEqual(mouthPoseAt(track,-1),{x:100,y:200,angle:0,scale:1});
 assert.deepEqual(mouthPoseAt(track,10),{x:118,y:191,angle:9,scale:1.09});
});

test('3コマ以上続く動き（段差・本当の動き）は消さない',()=>{
 const frames=Array.from({length:12},(_,i)=>[100,i<5?200:203,0,1]),track={fps:96,frames};
 for(let i=0;i<12;i++)assert.equal(pose(track,i).y,i<5?200:203,String(i));
 const bump=Array.from({length:12},(_,i)=>[100,i>=4&&i<7?198:200,0,1]);
 for(let i=4;i<7;i++)assert.equal(pose({fps:96,frames:bump},i).y,198,String(i));
});
