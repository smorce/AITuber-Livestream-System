const {test}=require('node:test');
const assert=require('node:assert/strict');
const {jawTrack,jawAt,videoBreath,faceSpot,faceWeights,VIDEO_BREATH_PX,SHAPE_RATE}=require('../web/avatar-core.js');

const shapes=[...Array(6).fill('closed'),...Array(6).fill('a'),...Array(6).fill('closed'),...Array(6).fill('i'),...Array(6).fill('closed')];

test('あごの開きは、口の形と開き幅から決まり、長く閉じた間は0、大きく開く母音ほど大きい',()=>{
 const jaw=jawTrack(shapes,shapes.map(()=>1));
 assert.equal(jaw.length,shapes.length);
 assert.ok(jaw.every(v=>v>=0&&v<=1));
 assert.equal(jaw[0],0);assert.equal(jaw[shapes.length-1],0);
 assert.ok(Math.max(...jaw.slice(6,12))>Math.max(...jaw.slice(18,24)));
 // 開き幅が小さいコマは、あごも小さく開く
 assert.ok(Math.max(...jawTrack(shapes,shapes.map(()=>.6)).slice(6,12))<Math.max(...jaw.slice(6,12)));
});

test('あごの開きはコマの間でなめらかに変わり、前後に偏らない（音声とずれない）',()=>{
 const jaw=jawTrack(shapes,shapes.map(()=>1));
 for(let i=1;i<jaw.length;i++)assert.ok(Math.abs(jaw[i]-jaw[i-1])<=.35,'jump at '+i);
 const back=jawTrack([...shapes].reverse(),shapes.map(()=>1));
 [...jaw].reverse().forEach((v,i)=>assert.ok(Math.abs(back[i]-v)<1e-12));
 // コマの間は補間する。話す前・記録がないときは0
 const mid=jawAt(jaw,7.5/SHAPE_RATE);
 assert.ok(mid>=Math.min(jaw[7],jaw[8])-1e-9&&mid<=Math.max(jaw[7],jaw[8])+1e-9);
 assert.equal(jawAt(jaw,-1),0);assert.equal(jawAt(null,1),0);
});

test('胸の呼吸は、予定の始めと終わりで0（待機動画とつながる）、途中は VIDEO_BREATH_PX までで上下する',()=>{
 assert.equal(videoBreath(0,8),0);
 assert.equal(videoBreath(8,8),0);
 assert.equal(videoBreath(9,8),0);
 const values=Array.from({length:800},(_,i)=>videoBreath(i/100,8));
 assert.ok(values.every(v=>v>=0&&v<=VIDEO_BREATH_PX));
 assert.ok(Math.max(...values)>VIDEO_BREATH_PX*.9);
 for(let i=1;i<values.length;i++)assert.ok(Math.abs(values[i]-values[i-1])<.05);
});

test('顔の位置は、口の位置・傾き・大きさに合わせて決める',()=>{
 const spot=faceSpot({x:100,y:50,angle:90,scale:2},10,0);
 assert.ok(Math.abs(spot.x-100)<1e-9&&Math.abs(spot.y-70)<1e-9);
 assert.deepEqual(faceSpot({x:100,y:50,angle:0,scale:1},0,12),{x:100,y:62});
});

test('あごと胸の変形の強さは、動画ごとに測った「隠れていない度合い」（0〜9 のコマごとの文字列）から引き、測っていなければ0',()=>{
 const clip={fps:24,face:{chin:'9990',chest:'0099'}};
 assert.deepEqual(faceWeights(clip,0),{chin:1,chest:0});
 const half=faceWeights(clip,2.5/24);
 assert.ok(Math.abs(half.chin-.5)<1e-9&&Math.abs(half.chest-1)<1e-9);
 assert.deepEqual(faceWeights(clip,99),{chin:0,chest:1});
 assert.deepEqual(faceWeights({fps:24},1),{chin:0,chest:0});
});
