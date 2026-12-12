const {test}=require('node:test');
const assert=require('node:assert/strict');
const {videoRoute,videoPlan,videoAt,videoLead,VIDEO_LATE,VIDEO_RATE_MAX,VIDEO_LEAD_MAX,VIDEO_SETTLE,VIDEO_HOP}=require('../web/avatar-core.js');

// 動画は「開始のキーフレーム→終了のキーフレーム」。キーフレームごとに対応するタグを持つ。
const clips=[
 {from:'正面',to:'強調',duration:2},
 {from:'強調',to:'胸に手',duration:3},
 {from:'胸に手',to:'正面',duration:2},
 {from:'強調',to:'正面',duration:2},
 {from:'正面',to:'正面',duration:4},
];
const graph={home:'正面',keyframes:{'正面':[],'強調':['emphasis'],'胸に手':['hand_chest'],'感謝':['thanks']},clips};
const brief=plan=>plan.map(s=>[s.clip,s.start,s.end,s.offset,!!s.hold]);

test('目標のキーフレームへ、合計時間が最短になるよう動画を乗り継ぐ',()=>{
 assert.deepEqual(videoRoute(clips,'正面','胸に手'),[0,1]);
 assert.deepEqual(videoRoute(clips,'胸に手','強調'),[2,0]);
 assert.deepEqual(videoRoute(clips,'正面','正面'),[]);
 assert.equal(videoRoute(clips,'正面','感謝'),null);
});

test('直通の動画があれば、乗り継ぎの方が VIDEO_HOP 秒より短くならない限り直通を使う',()=>{
 const direct=[{from:'A',to:'B',duration:3},{from:'A',to:'C',duration:1},{from:'C',to:'B',duration:1}];
 assert.deepEqual(videoRoute(direct,'A','B'),[0]);
 direct[0].duration=2+VIDEO_HOP+.1;
 assert.deepEqual(videoRoute(direct,'A','B'),[1,2]);
});

test('タグの言葉の時刻に目標のキーフレームへ着くよう逆算して動き出し、話し終わりに正面へ戻る',()=>{
 const plan=videoPlan(graph,10,[{gesture:'hand_chest',anchor:6}]);
 assert.deepEqual(brief(plan),[
  [0,0,1,0,true],      // 動き出すまでは正面で止まる
  [0,1,3,0,false],[1,3,6,0,false],
  [1,6,8,3,true],      // 着いたら最後のコマで止まる
  [2,8,10,0,false],    // 話し終わりに正面へ着く
 ]);
});

test('待つ間は、今のキーフレームに戻る動画が収まれば流す',()=>{
 const plan=videoPlan(graph,14,[{gesture:'hand_chest',anchor:10}]);
 assert.deepEqual(brief(plan).slice(0,3),[[4,0,4,0,false],[4,4,5,4,true],[0,5,7,0,false]]);
});

test('間に合わない身ぶりは、動画を VIDEO_RATE_MAX 倍まで速めて言葉の時刻に着かせる',()=>{
 const plan=videoPlan(graph,10,[{gesture:'hand_chest',anchor:4}]);
 const moving=plan.filter(s=>!s.hold).slice(0,2);
 assert.deepEqual(moving.map(s=>[s.clip,+s.start.toFixed(3),+s.end.toFixed(3),s.rate]),[[0,0,1.6,1.25],[1,1.6,4,1.25]]);
 const at=videoAt(plan,2.8);
 assert.deepEqual([at.clip,+at.time.toFixed(6),at.hold,at.rate],[1,1.5,false,1.25]);
});

test('速めても間に合わない身ぶりは、次のタグ（なければ話し終わり）の VIDEO_SETTLE 秒前までに着くなら遅れて出す',()=>{
 const fastest=5/VIDEO_RATE_MAX;
 // タグはその後の言葉に付くので、その言葉の間に着けばよい
 const alone=videoPlan(graph,8,[{gesture:'hand_chest',anchor:0}]);
 assert.ok(alone.some(s=>s.clip===1&&!s.hold));
 assert.equal(alone.find(s=>s.clip===0).rate,VIDEO_RATE_MAX);
 // 次のタグまでに着けなければ省く
 const crowded=videoPlan(graph,8,[{gesture:'hand_chest',anchor:0},{gesture:'emphasis',anchor:3}]);
 assert.ok(!crowded.some(s=>s.clip===1));
 // 言葉の間が短くても、VIDEO_LATE 秒までの遅れは許す
 const next=fastest+VIDEO_SETTLE;
 const late=videoPlan(graph,10,[{gesture:'hand_chest',anchor:fastest-VIDEO_LATE+.1},{gesture:'emphasis',anchor:next}]);
 assert.deepEqual(late.slice(0,2).map(s=>[s.clip,s.rate]),[[0,VIDEO_RATE_MAX],[1,VIDEO_RATE_MAX]]);
 const skipped=videoPlan(graph,10,[{gesture:'hand_chest',anchor:fastest-VIDEO_LATE-.1},{gesture:'emphasis',anchor:next-.2}]);
 assert.ok(!skipped.some(s=>s.clip===1));
});

test('最初の身ぶりが間に合わない分だけ、話し始めを VIDEO_LEAD_MAX 秒まで遅らせる',()=>{
 assert.equal(videoLead(graph,[{gesture:'emphasis',anchor:1.5}],10),.5);
 assert.equal(videoLead(graph,[{gesture:'hand_chest',anchor:3},{gesture:'emphasis',anchor:9}],10),VIDEO_LEAD_MAX);
 assert.equal(videoLead(graph,[{gesture:'emphasis',anchor:3}],10),0);
 // 行けない・今いるキーフレームのタグは数えず、遅らせても速めても間に合わない身ぶりのためには遅らせない
 assert.equal(videoLead(graph,[{gesture:'thanks',anchor:0},{gesture:'emphasis',anchor:1}],10),1);
 assert.equal(videoLead(graph,[{gesture:'hand_chest',anchor:0}],3),0);
 assert.equal(videoLead(graph,[],10),0);
});

test('行けないキーフレームのタグと、今いるキーフレームのタグは無視する',()=>{
 const plan=videoPlan(graph,3,[{gesture:'thanks',anchor:1}]);
 assert.deepEqual(brief(plan),[[0,0,3,0,true]]);
 const twice=videoPlan(graph,12,[{gesture:'emphasis',anchor:3},{gesture:'emphasis',anchor:5}]);
 assert.equal(twice.filter(s=>s.clip===0&&!s.hold).length,1);
});

test('着いた身ぶりは VIDEO_SETTLE 秒は見せてから次へ動く。話し終わりに戻れなければ速めて戻り、話し終わりより後に着いてもよい',()=>{
 const plan=videoPlan(graph,6.5,[{gesture:'hand_chest',anchor:6}]);
 const [held,last]=plan.slice(-2);
 assert.deepEqual([held.clip,held.start,held.end,held.hold],[1,6,6+VIDEO_SETTLE,true]);
 assert.deepEqual([last.clip,last.start,+last.end.toFixed(3),last.rate],[2,6+VIDEO_SETTLE,+(6+VIDEO_SETTLE+2/VIDEO_RATE_MAX).toFixed(3),VIDEO_RATE_MAX]);
 // 次の身ぶりも、前の身ぶりを見せ終わってから動き出せる場合だけ出す
 const hand=2+VIDEO_SETTLE+3/VIDEO_RATE_MAX-VIDEO_LATE-.1;
 const close=videoPlan(graph,12,[{gesture:'emphasis',anchor:2},{gesture:'hand_chest',anchor:hand},{gesture:'emphasis',anchor:hand+VIDEO_LATE+VIDEO_SETTLE}]);
 assert.ok(!close.some(s=>s.clip===1));
});

test('時刻から、出す動画とその中の時刻を引く',()=>{
 const plan=videoPlan(graph,10,[{gesture:'hand_chest',anchor:6}]);
 assert.deepEqual(videoAt(plan,.5),{clip:0,time:0,hold:true,rate:1});
 assert.deepEqual(videoAt(plan,4),{clip:1,time:1,hold:false,rate:1});
 assert.deepEqual(videoAt(plan,7),{clip:1,time:3,hold:true,rate:1});
 assert.deepEqual(videoAt(plan,-1),{clip:0,time:0,hold:true,rate:1});
 assert.deepEqual(videoAt(plan,99),{clip:2,time:2,hold:false,rate:1});
});

test('身ぶりで止めている間は、呼吸と体の揺れをつける。止めた区間の出入りでは0に戻し、動画が流れているときは揺らさない',()=>{
 const {holdMotion,HOLD_IN,HOLD_OUT}=require('../web/avatar-core.js');
 const plan=[{clip:0,start:0,end:2,offset:0,hold:false,rate:1},{clip:0,start:2,end:8,offset:1.9,hold:true,rate:1},{clip:1,start:8,end:10,offset:0,hold:false,rate:1}];
 const still={scale:1,angle:0};
 assert.deepEqual(holdMotion(plan,1,3),still);// 動画が流れている
 assert.deepEqual(holdMotion(plan,9,3),still);
 assert.deepEqual(holdMotion(plan,2,3),still);// 止めた瞬間は動画と同じ絵
 assert.deepEqual(holdMotion(plan,8-1e-9,3),still);// 流れ出す直前も同じ絵
 const mid=[];
 for(let now=0;now<10;now+=.25)mid.push(holdMotion(plan,5,now));
 assert.ok(mid.some(m=>m.scale>1)&&mid.every(m=>m.scale>=1&&m.scale<=1.01),JSON.stringify(mid));
 assert.ok(mid.some(m=>m.angle>0)&&mid.some(m=>m.angle<0)&&mid.every(m=>Math.abs(m.angle)<=.6),JSON.stringify(mid));
 // 出入りはなめらか（途中の大きさ）
 const enter=holdMotion(plan,2+HOLD_IN/2,1.8),full=holdMotion(plan,5,1.8);
 assert.ok(Math.abs(enter.angle)<Math.abs(full.angle)&&Math.abs(enter.angle)>0,JSON.stringify([enter,full]));
 assert.ok(HOLD_OUT>0);
});
