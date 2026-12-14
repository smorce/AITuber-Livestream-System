const {test}=require('node:test');
const assert=require('node:assert/strict');
const {videoEventLog,switchLag,renderGap,VIDEO_EVENT_LOG,VIDEO_EVENT_MERGE,VIDEO_LAG}=require('../web/avatar-core.js');

test('続けて起きた同じ種類・同じ動画の出来事は1件にまとめ、最大の秒数と回数を残す',()=>{
 let log=videoEventLog([],{type:'seek',clip:'腕組み.mp4',seconds:.6},100);
 log=videoEventLog(log,{type:'seek',clip:'腕組み.mp4',seconds:.9},100+VIDEO_EVENT_MERGE/2);
 log=videoEventLog(log,{type:'seek',clip:'腕組み.mp4',seconds:.7},100+VIDEO_EVENT_MERGE);
 assert.deepEqual(log,[{type:'seek',clip:'腕組み.mp4',seconds:.9,count:3,first:100,last:100+VIDEO_EVENT_MERGE}]);
 // 間が空いた・別の動画・別の種類は分ける。
 log=videoEventLog(log,{type:'seek',clip:'腕組み.mp4',seconds:.6},103);
 log=videoEventLog(log,{type:'seek',clip:'待機.mp4',seconds:.6},103);
 log=videoEventLog(log,{type:'gap',clip:'待機.mp4',seconds:.3},103);
 assert.equal(log.length,4);
});

test('記録は直近の VIDEO_EVENT_LOG 件だけ残す',()=>{
 let log=[];
 for(let i=0;i<VIDEO_EVENT_LOG+5;i++)log=videoEventLog(log,{type:'gap',clip:'a',seconds:i},i*10);
 assert.equal(log.length,VIDEO_EVENT_LOG);
 assert.equal(log[0].seconds,5);
});

test('切り替えの前の動画が、同じ発話の予定位置より VIDEO_LAG 秒を超えて遅れていたときだけ遅れを返す',()=>{
 const plan=[];
 assert.ok(Math.abs(switchLag({time:2,hold:false,plan},1.5,plan)-.5)<1e-9);
 assert.equal(switchLag({time:2,hold:false,plan},2-VIDEO_LAG/2,plan),0);
 // 止めている間・別の発話（発話の間）・最初の切り替えは数えない。
 assert.equal(switchLag({time:2,hold:true,plan},1,plan),0);
 assert.equal(switchLag({time:2,hold:false,plan:[]},1,plan),0);
 assert.equal(switchLag(null,1,plan),0);
});

test('同じ発話で描画が VIDEO_LAG 秒を超えて空いたら、空いた秒数を返す（発話の間は数えない）',()=>{
 const a={},b={};
 let r=renderGap(null,{now:10,speech:a});
 assert.equal(r.gap,0);
 r=renderGap(r,{now:10.1,speech:a});assert.equal(r.gap,0);
 r=renderGap(r,{now:10.1+VIDEO_LAG+.05,speech:a});assert.ok(Math.abs(r.gap-(VIDEO_LAG+.05))<1e-9);
 r=renderGap(r,{now:20,speech:b});assert.equal(r.gap,0);
});

test('表示コマ（mediaTime）が再生位置より FRAME_LAG 秒以上遅れたら知らせる。続く間は FRAME_LAG_STEP 秒悪化するごとに1回だけ',()=>{
 const {frameLag,FRAME_LAG,FRAME_LAG_STEP}=require('../web/avatar-core.js');
 const watch={mediaTime:1,at:10,seen:true,reported:0};
 assert.deepEqual(frameLag(watch,{now:10.1,current:1.1}),{lag:0,stalled:false,reported:0});
 let r=frameLag(watch,{now:10.1,current:1+FRAME_LAG+.01});
 assert.ok(Math.abs(r.lag-(FRAME_LAG+.01))<1e-9&&!r.stalled);
 r=frameLag({...watch,reported:r.reported},{now:10.1,current:1+FRAME_LAG+.2});
 assert.equal(r.lag,0);
 r=frameLag({...watch,reported:r.reported},{now:10.1,current:1+FRAME_LAG+FRAME_LAG_STEP+.02});
 assert.ok(r.lag>0);
 // 追いついたら、次に遅れたときにまた知らせる。
 assert.equal(frameLag({...watch,reported:.5},{now:10.1,current:1.05}).reported,0);
});

test('コマの知らせが止まったまま再生位置だけ進んだら、止まりとして知らせる',()=>{
 const {frameLag,FRAME_LAG}=require('../web/avatar-core.js');
 const r=frameLag({mediaTime:2,at:10,seen:true,reported:0},{now:10.5,current:2.5});
 assert.ok(r.lag>=FRAME_LAG&&r.stalled);
});

test('その再生器でまだ一度もコマの知らせがなければ（非対応など）知らせない',()=>{
 const {frameLag}=require('../web/avatar-core.js');
 assert.equal(frameLag({mediaTime:0,at:0,seen:false,reported:0},{now:5,current:3}).lag,0);
});

test('サーバーへ送る映像の記録は、発生時刻・種類・発話IDと数値・動画名だけの1行にする',()=>{
 const {videoDiag,planClips}=require('../web/avatar-core.js');
 assert.deepEqual(videoDiag('seek','r1',{type:'seek',clip:'a.mp4',seconds:.6,planned:1,current:.4},5000),
   {type:'video_diag',at:5000,kind:'seek',run:'r1',clip:'a.mp4',seconds:.6,planned:1,current:.4});
 assert.deepEqual(videoDiag('end','r1',{reason:'ended'},7000),{type:'video_diag',at:7000,kind:'end',run:'r1',reason:'ended'});
 const graph={clips:[{file:'待機→腕組み.mp4'},{file:'腕組み→待機.mp4'}]};
 assert.deepEqual(planClips(graph,[{clip:0},{clip:1},{clip:1}]),['待機→腕組み.mp4','腕組み→待機.mp4']);
 assert.deepEqual(planClips(null,undefined),[]);
});
