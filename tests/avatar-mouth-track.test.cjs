const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mouthPoseAt,mouthMatrix}=require('../web/avatar-core.js');

// tools/mouth_track.py が書く形：frames[i]=[x, y, 角度(度), 倍率]
const track={fps:24,frames:[[100,200,0,1],[102,198,2,1.1],[104,196,4,1.2]]};
const close=(a,b)=>Math.abs(a-b)<1e-9;

test('動画の時刻に合わせて、前後のコマの口の位置をなめらかにつなぐ',()=>{
 assert.deepEqual(mouthPoseAt(track,0),{x:100,y:200,angle:0,scale:1});
 const half=mouthPoseAt(track,1.5/24);
 assert.ok(close(half.x,103)&&close(half.y,197)&&close(half.angle,3)&&close(half.scale,1.15));
});

test('動画の範囲外の時刻は、最初か最後のコマの位置にする',()=>{
 assert.deepEqual(mouthPoseAt(track,-1),{x:100,y:200,angle:0,scale:1});
 assert.deepEqual(mouthPoseAt(track,10),{x:104,y:196,angle:4,scale:1.2});
});

test('口の絵の中心が口の位置に来る描画の変換を作る',()=>{
 // 画素の中心を整数とする座標なので、Canvas では 0.5 ずらす。
 const [a,b,c,d,e,f]=mouthMatrix({x:49.5,y:59.5,angle:0,scale:1},20,10);
 assert.deepEqual([a,b,c,d],[1,0,0,1]);
 assert.ok(close(e,40)&&close(f,55));
 const turned=mouthMatrix({x:50,y:60,angle:90,scale:2},20,10);
 // 絵の中心 (10,5) が (50.5,60.5) に来る。
 assert.ok(close(turned[0]*10+turned[2]*5+turned[4],50.5));
 assert.ok(close(turned[1]*10+turned[3]*5+turned[5],60.5));
 assert.ok(close(turned[1],2)&&Math.abs(turned[0])<1e-9);
});
