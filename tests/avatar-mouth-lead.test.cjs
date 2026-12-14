const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mouthState,audioDelay,mouthTrack,SHAPE_RATE}=require('../web/avatar-core.js');

// 1/24 秒ごとの口：0〜2 コマ目は閉じ、3 コマ目から「あ」。
const shapes=['closed','closed','closed','a','a','a'];
const speech={shapes,openings:[.6,.6,.6,1,1,1],jaw:[0,0,0,1,1,1],duration:shapes.length/SHAPE_RATE,lead:0,mouthLead:0};

test('mouth_lead が無ければ、口は今までどおり音声の位置で決まる',()=>{
 assert.equal(mouthState(speech,2.5/SHAPE_RATE).mouth,'closed');
 assert.equal(mouthState({...speech,mouthLead:undefined},3.5/SHAPE_RATE).mouth,'a');
});

test('口の形・開き・あごだけを mouth_lead 秒先の音声に合わせる（1回だけ）',()=>{
 const ahead={...speech,mouthLead:1/SHAPE_RATE},state=mouthState(ahead,2.5/SHAPE_RATE);
 assert.equal(state.mouth,'a');
 assert.equal(state.opening,1);
 assert.equal(state.jaw,1);
 // 2 コマ分先に進んでいない（二重に足していない）。
 assert.equal(mouthState(ahead,1.5/SHAPE_RATE).mouth,'closed');
});

test('先に進めた口は、音声の終わりより mouth_lead 秒早く閉じる',()=>{
 const ahead={...speech,mouthLead:2/SHAPE_RATE};
 assert.deepEqual(mouthState(ahead,speech.duration-1/SHAPE_RATE),{opening:1,mouth:'closed',previousMouth:'closed',mouthMix:1,jaw:0});
});

test('音声の予約は、身ぶりの先行と mouth_lead の長い方だけ遅らせる（語頭の口を欠かさない）',()=>{
 assert.equal(audioDelay({lead:0,mouthLead:.15}),.15);
 assert.equal(audioDelay({lead:.4,mouthLead:.15}),.4);
 assert.equal(audioDelay({lead:.2}),.2);
 assert.equal(audioDelay({lead:0,mouthLead:-.1}),0);
});

// 無音の中に、閾値を少し超える1コマ（息継ぎ）と、はっきりした1コマ（短い音）を置く。
function frames(levels,rate=24000){
 const n=rate/SHAPE_RATE,data=new Float32Array(levels.length*n);
 levels.forEach((db,i)=>{
   if(db===null)return;
   const amp=Math.SQRT2*10**(db/20);
   for(let j=0;j<n;j++)data[i*n+j]=amp*Math.sin(2*Math.PI*700*(i*n+j)/rate);
 });
 return {channels:[data],rate};
}

test('前後が閉じた弱い1コマ（息継ぎ）は閉じたままにする',()=>{
 const {channels,rate}=frames([null,null,null,-38,null,null,null]);
 assert.equal(mouthTrack(channels,rate).shapes[3],'closed');
});

test('前後が閉じていても、はっきりした1コマや2コマ続く弱い声は開く',()=>{
 const loud=frames([null,null,null,-15,null,null,null]);
 assert.notEqual(mouthTrack(loud.channels,loud.rate).shapes[3],'closed');
 const two=frames([null,null,null,-38,-38,null,null,null]);
 const shapes=mouthTrack(two.channels,two.rate).shapes;
 assert.ok(shapes[3]!=='closed'&&shapes[4]!=='closed',shapes.join());
});
