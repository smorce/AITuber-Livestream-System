const {test}=require('node:test');
const assert=require('node:assert/strict');
const {videoRoute,videoPlan,videoAt,videoLead,videoPreseeks,videoSlots,videoSkipsIn,VIDEO_LATE,VIDEO_RATE_MAX,VIDEO_LEAD_MAX,VIDEO_SETTLE,VIDEO_HOP,VIDEO_FIT_RETURN,VIDEO_FIT_TAIL,VIDEO_FIT_RATE,VIDEO_FIT_TAILS}=require('../web/avatar-core.js');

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
 assert.deepEqual(brief(plan),[[4,0,4,0,false]]);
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
 assert.deepEqual(videoAt(plan,.5),{clip:0,slot:0,time:0,hold:true,rate:1});
 assert.deepEqual(videoAt(plan,4),{clip:1,slot:0,time:1,hold:false,rate:1});
 assert.deepEqual(videoAt(plan,7),{clip:1,slot:0,time:3,hold:true,rate:1});
 assert.deepEqual(videoAt(plan,-1),{clip:0,slot:0,time:0,hold:true,rate:1});
 assert.deepEqual(videoAt(plan,99),{clip:2,slot:0,time:2,hold:false,rate:1});
});

test('身ぶりに着いたら、待ち時間に収まらなくても、すぐにその身ぶりに戻る動画（短い方）を流す',()=>{
 const loops=[...clips,{from:'強調',to:'強調',duration:4.5},{from:'強調',to:'強調',duration:2.5}];
 const plan=videoPlan({...graph,clips:loops},14,[{gesture:'emphasis',anchor:2},{gesture:'hand_chest',anchor:6.5}]);
 assert.deepEqual(brief(plan).slice(0,2),[[0,0,2,0,false],[6,2,4.5,0,false]]);
 // 流し終えてから次の身ぶりへ動き出す（遅れた分は速めて取り戻す）
 assert.deepEqual([plan[2].clip,plan[2].start,plan[2].rate],[1,4.5,VIDEO_RATE_MAX]);
 // 身ぶりに戻る動画がなければ、これまでどおり VIDEO_SETTLE 秒止めて見せる
 const still=videoPlan(graph,14,[{gesture:'emphasis',anchor:2},{gesture:'hand_chest',anchor:2+VIDEO_SETTLE+3}]);
 assert.deepEqual(brief(still).slice(1,3),[[0,2,2+VIDEO_SETTLE,2,true],[1,2+VIDEO_SETTLE,2+VIDEO_SETTLE+3,0,false]]);
});

test('最後まで正面のまま（身ぶりなし）でも、正面に戻る動画を、収まらなくても流して固まらない',()=>{
 assert.deepEqual(brief(videoPlan(graph,3,[])),[[4,0,4,0,false]]);
 // 1本目が収まった後の残りも、止めずに続けて流す
 assert.deepEqual(brief(videoPlan(graph,5,[])),[[4,0,4,0,false],[4,4,8,0,false]]);
});

// 使う範囲（in/out 秒）を測った動画。24fps のコマ数で書く。入りはコマ65まで、しゃべり待ち（長い方）はコマ11〜76。
const f=n=>n/24;
const fitClips=[
 {from:'正面',to:'照',duration:f(71),fps:24,out:f(66)},
 {from:'照',to:'照',duration:f(56),fps:24},
 {from:'照',to:'照',duration:f(107),fps:24,in:f(11),out:f(77)},
 {from:'照',to:'正面',duration:f(66),fps:24},
 {from:'正面',to:'正面',duration:4,fps:24},
];
const fitGraph={home:'正面',keyframes:{'正面':[],'照':['shy'],'強調':['emphasis']},clips:[...fitClips,{from:'正面',to:'強調',duration:2,fps:24},{from:'強調',to:'正面',duration:2,fps:24},{from:'強調',to:'強調',duration:3,fps:24}]};
const untimed={...fitGraph,clips:fitGraph.clips.map(({in:_i,out:_o,...c})=>c)};
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-6,a+' != '+b);

test('身ぶりが最初の1つだけで時間が合えば、入り・長いしゃべり待ち（1.0倍）・戻りを止めずにつなぎ、余韻の範囲で戻る',()=>{
 const lead=videoLead(fitGraph,[{gesture:'shy',anchor:0}],4.16),duration=4.16+lead;
 const plan=videoPlan(fitGraph,duration,[{gesture:'shy',anchor:lead}]);
 assert.deepEqual(plan.map(s=>[s.clip,s.hold,s.offset]),[[0,false,0],[2,false,f(11)],[3,false,0]]);
 const [entry,loop,back]=plan;
 // しゃべり待ちは 1.0 倍。戻り始めは VIDEO_FIT_TAILS の範囲で、1.0 倍のまま最も目標（0.55秒後）に近い時刻。
 close(loop.rate,1);
 assert.ok(loop.end>=duration+VIDEO_FIT_TAILS[0]-1e-6&&loop.end<=duration+VIDEO_FIT_TAILS[1]+1e-6);
 close(entry.start,0);close(entry.end,loop.start);close(back.start,loop.end);
 close(back.end,back.start+f(66)/VIDEO_FIT_RETURN);
 // 入りは使う範囲の終わり（out）で着き、しゃべり待ちは in〜out を流しきり、戻りは最後のコマまで
 close(videoAt(plan,entry.end-1e-9).time,f(66));
 close(videoAt(plan,loop.start).time,f(11));
 close(videoAt(plan,loop.end-1e-9).time,f(77));
 close(videoAt(plan,back.end-1e-9).time,f(66));
 close(videoAt(plan,back.end+1).time,f(66));
});

test('つないだ予定の速さは、待機動画と同じ等速で始まって終わり、区間の境目でもなめらかに変わる',()=>{
 const plan=videoPlan(fitGraph,5.16,[{gesture:'shy',anchor:1}]),end=plan[2].end,step=1/240;
 const near=(a,b,eps)=>assert.ok(Math.abs(a-b)<eps,a+' != '+b);
 near(videoAt(plan,0).rate,1,1e-6);near(videoAt(plan,end-1e-9).rate,1,1e-6);
 for(const seam of [plan[0].end,plan[1].end])near(videoAt(plan,seam-1e-7).rate,videoAt(plan,seam+1e-7).rate,1e-4);
 let prev=videoAt(plan,0);
 for(let t=step;t<end;t+=step){
  const now=videoAt(plan,t);
  assert.ok(now.rate>=VIDEO_FIT_RATE[0]&&now.rate<=VIDEO_FIT_RATE[1],'rate '+now.rate+' at '+t);
  assert.ok(Math.abs(now.rate-prev.rate)<.01,'rate jumps at '+t);
  // 動画の中の時刻は、その瞬間の速さで進む（速さと時刻がずれない）
  if(now.clip===prev.clip)near(now.time-prev.time,(now.rate+prev.rate)/2*step,1e-4);
  prev=now;
 }
});

test('同じ動画をまた使うときは、もう一方の再生器を使う（続けて使っても、流しながら次の位置へ合わせておける）',()=>{
 const plan=videoSlots([{clip:4},{clip:4},{clip:0},{clip:4},{clip:1}]);
 assert.deepEqual(plan.map(s=>s.slot),[0,1,0,0,0]);
 assert.equal(videoAt(videoSlots([{clip:4,start:0,end:1,offset:0},{clip:4,start:1,end:2,offset:0}]),1.5).slot,1);
});

test('使う前に、各再生器を次に使う位置へ合わせておく。前に最後まで流した動画のために、頭から使う区間も含める。止めるコマは数えない',()=>{
 const plan=videoSlots(videoPlan(fitGraph,5.16,[{gesture:'shy',anchor:1}]));
 assert.deepEqual(videoPreseeks(plan),plan.filter(s=>!s.hold).map(s=>({clip:s.clip,slot:s.slot,offset:s.offset})));
 assert.ok(videoPreseeks(plan).some(s=>s.clip===2&&s.offset===f(11)));
 assert.ok(videoPreseeks(plan).some(s=>s.offset===0));
});

test('切り替えた後は、まだ始まっていない区間だけを、再生器ごとに最初の1回分だけ合わせる',()=>{
 const plan=videoSlots([
  {clip:4,start:0,end:1,offset:.5},{clip:4,start:1,end:2,offset:.5},{clip:0,start:2,end:3,offset:0},
  {clip:4,start:3,end:4,offset:.5},{clip:4,start:4,end:5,offset:.7},{clip:1,start:5,end:6,offset:0,hold:true}]);
 assert.deepEqual(videoPreseeks(plan,1.2),[{clip:0,slot:0,offset:0},{clip:4,slot:0,offset:.5},{clip:4,slot:1,offset:.7}]);
 assert.deepEqual(videoPreseeks(plan,5.5),[]);
});

test('使う範囲より前のコマにいて、予定がその範囲に入っていれば、ずれが小さくても飛ぶ',()=>{
 const loop=fitClips[2];
 assert.equal(videoSkipsIn(loop,0,f(11)),true);
 assert.equal(videoSkipsIn(loop,f(11)-.01,f(11)+.01),false);
 assert.equal(videoSkipsIn(loop,.1,.2),false);
 assert.equal(videoSkipsIn(fitClips[1],0,.3),false);
});

// どのキーフレームにもしゃべり待ち動画がある動画の組（実際の素材と同じ形）。
const chainClips=[
 {from:'正面',to:'正面',duration:5,fps:24,in:.8,out:4},
 {from:'正面',to:'A',duration:2.5,fps:24,out:2.3},{from:'A',to:'正面',duration:2.5,fps:24},
 {from:'A',to:'A',duration:2.3,fps:24,in:.4,out:2},{from:'A',to:'A',duration:4.4,fps:24,in:.45,out:3.2},
 {from:'正面',to:'B',duration:2,fps:24},{from:'B',to:'正面',duration:2.2,fps:24},
 {from:'A',to:'B',duration:2.4,fps:24},{from:'B',to:'A',duration:2.1,fps:24},
 {from:'B',to:'B',duration:3,fps:24,in:.3,out:2.6},
];
const chainGraph={home:'正面',keyframes:{'正面':[],'A':['a'],'B':['b']},clips:chainClips};
function chainCases(){
 const out=[];
 for(const d of [.6,1.5,2.5,3.4,4.16,5,6.5,8,12,20]){
  out.push([d,[]]);
  for(const g of ['a','b'])out.push([d,[{gesture:g,anchor:.26}]],[d,[{gesture:g,anchor:d*.48}]]);
  out.push([d,[{gesture:'a',anchor:.26},{gesture:'b',anchor:d*.5}]],[d,[{gesture:'b',anchor:.26},{gesture:'a',anchor:d*.5}]]);
 }
 return out;
}
function planned(d,cues){
 const lead=videoLead(chainGraph,cues,d),duration=d+lead;
 return {duration,plan:videoPlan(chainGraph,duration,cues.map(c=>({...c,anchor:c.anchor+lead})))};
}

test('しゃべり待ち動画のある組では、長さや身ぶりの数によらず、止めずにつなぎ、速さも境目で跳ばない',()=>{
 for(const [d,cues] of chainCases()){
  const {duration,plan}=planned(d,cues),name=JSON.stringify([d,cues]);
  assert.ok(plan.length&&plan[0].start===0&&plan.at(-1).end>=duration-1e-6,name);
  assert.ok(plan.every(s=>!s.hold),'hold in '+name);
  let at='正面';
  plan.forEach((s,i)=>{
   const c=chainClips[s.clip];
   assert.equal(c.from,at,'path '+name);at=c.to;
   if(i){close(s.start,plan[i-1].end);assert.ok(Math.abs(videoAt(plan,s.start-1e-7).rate-videoAt(plan,s.start+1e-7).rate)<.01,'rate jump '+name);}
   for(let t=s.start;t<s.end;t+=.04){const r=videoAt(plan,t);assert.ok(r.rate>=VIDEO_FIT_RATE[0]&&r.rate<=VIDEO_FIT_RATE[1],'rate '+r.rate+' '+name);}
  });
  assert.equal(at,'正面',name);
 }
});

test('最後の身ぶりは、話し終わりの後 VIDEO_FIT_TAILS 秒の間（なるべく VIDEO_FIT_TAIL 秒）まで動き続けてから戻る',()=>{
 for(const [d,cues] of chainCases()){
  if(!cues.length||d<2.5)continue;
  const {duration,plan}=planned(d,cues),back=plan.at(-1);
  if(chainClips[back.clip].from==='正面')continue;
  const tail=back.start-duration;
  assert.ok(tail>=VIDEO_FIT_TAILS[0]-1e-6&&tail<=VIDEO_FIT_TAILS[1]+1e-6,'tail '+tail+' '+JSON.stringify([d,cues]));
 }
 // しゃべり待ちを 1.0 倍で流すため、戻り始めは 0.55 秒ちょうどではなく、1.0 倍で入る最も近い時刻になる。
 const {duration,plan}=planned(5,[{gesture:'a',anchor:.26}]);
 const tail=plan.at(-1).start-duration;
 assert.ok(tail>=VIDEO_FIT_TAILS[0]-1e-6&&tail<=VIDEO_FIT_TAILS[1]+1e-6,'tail '+tail);
 for(const s of plan.slice(0,-1))if(chainClips[s.clip].from===chainClips[s.clip].to)close(s.rate,1);
});

test('身ぶりは言葉の時刻の近くで着き、行けない身ぶりは身ぶりなしと同じにする',()=>{
 const {plan}=planned(8,[{gesture:'b',anchor:4}]);
 const arrive=plan.find(s=>chainClips[s.clip].to==='B').end;
 assert.ok(arrive>=4-.3-1e-6&&arrive<=4+1.5,'arrive '+arrive);
 assert.deepEqual(planned(6,[{gesture:'none',anchor:1}]).plan,planned(6,[]).plan);
});
