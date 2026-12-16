// 口の時刻の計算：音声の位置と口の形がずれないこと、音声が終わったら口が閉じること。
// 表示コマの知らせ（rVFC）の mediaTime は「動画の中の秒」で、予定の時刻（音声の位置＋lead）とは物差しが違う。
// 予定の区間は使う範囲（in）から始まり、区間ごとに offset が変わるので、取り違えると区間の数だけずれる。
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const core=require('../web/avatar-core.js');
const {videoAt,planTimeAt}=core;

function player(){
 const scope={window:{},AITuberAvatarCore:core};
 vm.runInNewContext(fs.readFileSync(require.resolve('../web/avatar-player.js'),'utf8'),scope);
 return scope.window.AITuberAvatarPlayer;
}
// 実際の素材と同じ形の予定（使う範囲 in から流し、区間の境目で別の動画に切り替わる）。
// 予定の時刻 0 は音声の lead 秒前。2 秒目からは in=0.5 秒の動画、4.5 秒目からは in=0.25 秒の動画。
const PLAN=[
 {clip:0,slot:0,offset:0,start:0,end:2,hold:false,rate:1},
 {clip:1,slot:0,offset:.5,start:2,end:4.5,hold:false,rate:1},
 {clip:2,slot:0,offset:.25,start:4.5,end:6,hold:false,rate:1},
];
const LEAD=.5,DURATION=5;
const CLIPS=[{from:'正面',to:'照'},{from:'照',to:'照'},{from:'照',to:'正面'}];
// 1/24 秒ごとに違う名前の口にして、返ってきた口から「口がどの音声の位置にいるか」を逆算する。
function speech(){
 const shapes=Array.from({length:Math.ceil(DURATION*24)+48},(_,i)=>'s'+i);
 return {duration:DURATION,lead:LEAD,mouthLead:0,shapes,openings:shapes.map(()=>1),jaw:shapes.map(()=>0),plan:PLAN};
}
// position（音声の位置）のときの、体の映像の1コマ。lag は「映っているコマが予定より何秒遅れているか」。
function character(position,lag=0){
 const shown=videoAt(PLAN,position+LEAD);
 const elements=CLIPS.map((_,i)=>({id:'e'+i,currentTime:shown.time}));
 const element=elements[shown.clip];
 return {graph:{home:'正面',clips:CLIPS.map((c,i)=>({...c,elements:[elements[i]]}))},rest:2,active:element,
   frameWatch:{element,mediaTime:shown.time-lag,at:1e9,fresh:true}};
}
// frameState が決めた口の時刻（音声の位置）。口が閉じていれば null。
function mouthTime({frameState},position,lag){
 const state=frameState({character:{video:character(position,lag)},speech:speech()},position,1e9);
 if(!state.mouth||state.mouth==='closed')return null;
 return (+state.mouth.slice(1)+.5)/24; // 1コマの中点
}
const close=(a,b,eps=1e-6)=>assert.ok(Math.abs(a-b)<eps,`${a} != ${b}`);

test('表示コマの時刻（動画の中の秒）を、予定の時刻（音声の位置＋lead）に直す',()=>{
 // 予定の時刻 at のコマは、動画の中の時刻 shown.time。同じコマなら、直しても at のまま。
 const at=3.2,shown=videoAt(PLAN,at);
 close(planTimeAt(shown,at,shown.time),at);
 // 速さ 1 の区間では、動画の中の 0.5 秒の遅れは予定の 0.5 秒の遅れ。
 close(planTimeAt(shown,at,shown.time-.5),at-.5);
 // 速さ 1.25 の区間では、動画の中の 0.5 秒は予定の 0.4 秒。
 const fast={clip:0,slot:0,offset:0,start:0,end:2,hold:false,rate:1.25};
 close(planTimeAt({...fast,time:1,rate:1.25},2,1-.5),2-.4);
});

test('口の時刻は、予定のどの区間でも音声の位置に一致する（動画の中の秒と予定の秒を取り違えない）',()=>{
 const {frameState}=player();
 // 区間の始まり（in が 0 でない動画へ切り替わる所）をまたいで、全体を見る。
 for(const position of [0,.3,.9,1.5,1.99,2,2.5,3,3.9,4.49,4.5,4.9]){
  const mouth=mouthTime({frameState},position,0);
  assert.notEqual(mouth,null,`position ${position} で口が閉じている`);
  // 1コマ（1/24 秒）以内。1コマの中点で測るので、半分の 1/48 秒のずれは許す。
  close(mouth,position,1/24+.001);
 }
 // 旧：表示コマの時刻をそのまま予定の時刻として扱っていたため、2 秒目以降は 1.5 秒以上ずれた。
 const late=mouthTime({frameState},3,0);
 assert.ok(Math.abs(late-3)<1/24+.001,`3秒の口が ${late} 秒`);
});

test('音声が終わったら口は閉じる（映っているコマが遅れていても、終了後に口を動かさない）',()=>{
 const {frameState}=player();
 // 話し終わりの後（machine.phase は playing のまま、待機へ戻る動画が流れている間）。
 for(const position of [DURATION,DURATION+.05,DURATION+.3,DURATION+.9,DURATION+2]){
  for(const lag of [0,.2,.5]){
   assert.equal(mouthTime({frameState},position,lag),null,`position ${position} lag ${lag}`);
  }
 }
 // 終わる直前は、まだ動いている（終わりで急に止まったわけではない）。
 assert.notEqual(mouthTime({frameState},DURATION-.2,0),null);
});

test('映っているコマが遅れているときは、口もそのコマの音声の位置に合わせる（音声より先には出さない）',()=>{
 const {frameState}=player();
 // 体の映像が 0.2 秒遅れている（止まりかけ）→ 口も 0.2 秒手前のコマに合わせる（口だけ先に進めない）。
 close(mouthTime({frameState},3,.2),2.8,1/24+.001);
 // 体の映像が予定より進んでいる → 口は音声の位置で止める（音より先に出さない）。
 close(mouthTime({frameState},3,-.1),3,1/24+.001);
});
