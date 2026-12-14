const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mouthTrack,SHAPE_RATE}=require('../web/avatar-core.js');

// 1/24 秒ごとの音量(dB)どおりの音を作る（null は無音）。前後に無音を3コマずつ足す。
function shapesOf(levels,rate=24000){
 const all=[null,null,null,...levels,null,null,null],n=rate/SHAPE_RATE,data=new Float32Array(all.length*n);
 all.forEach((db,i)=>{
   if(db===null)return;
   const amp=Math.SQRT2*10**(db/20);
   for(let j=0;j<n;j++)data[i*n+j]=amp*Math.sin(2*Math.PI*700*(i*n+j)/rate);
 });
 return mouthTrack([data],rate).shapes.slice(3,3+levels.length);
}
const closedAt=shapes=>shapes.flatMap((s,i)=>s==='closed'?[i]:[]);

test('長い開きの中で、前後の山に挟まれた幅のある弱い谷では口を閉じる',()=>{
 // 前回の録画 6.875 秒からの14コマ。今までは全部開いたままだった。
 const shapes=shapesOf([-38,-37,-23,-23,-29,-39,-32,-26,-27,-37,-41,-21,-22,-30]);
 assert.deepEqual(closedAt(shapes),[5,10],shapes.join());
 // 谷の前後は開いたまま（閉じるのは谷の底だけ）。
 assert.ok(shapes[4]!=='closed'&&shapes[6]!=='closed'&&shapes[9]!=='closed',shapes.join());
});

test('2コマにまたがる谷も、隣だけでなく前後数コマの山と比べて見つける',()=>{
 const shapes=shapesOf([-23,-22,-23,-24,-33,-36,-24,-23,-22,-23]);
 assert.deepEqual(closedAt(shapes),[5],shapes.join());
});

test('短い開きは谷があっても閉じない（パカパカを増やさない）',()=>{
 const shapes=shapesOf([-23,-23,-33,-36,-23,-23]);
 assert.deepEqual(closedAt(shapes),[],shapes.join());
});

test('安定した長音・小声・浅い揺れは開いたまま',()=>{
 for(const levels of [Array(20).fill(-20),Array(20).fill(-38),Array.from({length:20},(_,i)=>i%2?-30:-23)]){
   const shapes=shapesOf(levels);
   assert.deepEqual(closedAt(shapes),[],levels.join());
 }
});

test('12コマ以上の開きでは、両側の山より約8dB下がる谷でも短く閉じる（前後に開きを3コマ残す）',()=>{
 // 前回の録画 1.96 秒からの20コマ。今までは全部開いたままだった。
 const shapes=shapesOf([-29,-28,-35,-40,-21,-19,-34,-36,-34,-28,-32,-26,-31,-36,-31,-31,-27,-24,-28,-33]);
 assert.deepEqual(closedAt(shapes),[3,7,13],shapes.join());
});

test('声が大きくても、長い開きの中の谷では閉じる',()=>{
 const shapes=shapesOf([-12,-10,-11,-19,-11,-10,-12,-11,-10,-19,-11,-10,-12,-11]);
 assert.deepEqual(closedAt(shapes),[3,9],shapes.join());
});

test('近い谷は深い方だけ閉じる',()=>{
 const shapes=shapesOf([-12,-10,-11,-12,-20,-11,-23,-12,-10,-11,-12,-10,-11,-12]);
 assert.deepEqual(closedAt(shapes),[6],shapes.join());
});
