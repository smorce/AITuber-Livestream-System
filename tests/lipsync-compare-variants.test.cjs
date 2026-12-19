const {test}=require('node:test');
const assert=require('node:assert/strict');
const core=require('../web/avatar-core.js');
const {VARIANTS,mouthFor}=require('../tools/lipsync_compare/variants.js');
const {mouthState,jawTrack,SHAPE_RATE}=core;

// 開いた口に挟まれた1コマだけの閉じ（4コマ目）と、語尾の閉じ。
const shapes=['closed','u','u','u','closed','a','a','a','closed','closed'];
const openings=shapes.map(s=>s==='closed'?.58:.9);
const speech={shapes,openings,jaw:jawTrack(shapes,openings),duration:shapes.length/SHAPE_RATE,mouthLead:0};
// 体の映像に合わせた口（今の frameState の結果の代わり）。音声とは別の値にしておく。
const shown={clip:'x',opening:.3,mouth:'o',previousMouth:'o',mouthMix:1,jaw:.7};
const pick=s=>({opening:s.opening,mouth:s.mouth,previousMouth:s.previousMouth??s.previous,mouthMix:s.mouthMix??s.mix,jaw:s.jaw});
const byId=id=>VARIANTS.find(v=>v.id===id);

test('比べる口の合わせ方は4つで、名前と説明がある',()=>{
 assert.deepEqual(VARIANTS.map(v=>v.id),['A','B','C','D']);
 for(const v of VARIANTS)assert.ok(v.name&&v.detail,v.id);
});

test('A は今の口（体のコマに合わせた口）をそのまま使う',()=>{
 assert.deepEqual(mouthFor(byId('A'),speech,shown,3.5/SHAPE_RATE,.15),shown);
});

test('B は口を音声の位置に合わせ、先に出さない',()=>{
 for(const f of [.5,2.5,4.5,6.5]){
  const out=mouthFor(byId('B'),speech,shown,f/SHAPE_RATE,.15);
  assert.deepEqual(pick(out),pick(mouthState({...speech,mouthLead:0},f/SHAPE_RATE)),String(f));
  assert.equal(out.clip,'x');
 }
});

test('C は口を音声より mouth_lead 秒先に出す（12-16 より前と同じ）',()=>{
 for(const f of [.5,2.5,4.5,6.5]){
  const out=mouthFor(byId('C'),speech,shown,f/SHAPE_RATE,.15);
  assert.deepEqual(pick(out),pick(mouthState({...speech,mouthLead:.15},f/SHAPE_RATE)),String(f));
 }
});

test('D は C と同じ時刻で、1コマだけの閉じもしっかり閉じる',()=>{
 const lead=1/SHAPE_RATE;
 // 閉じのコマ（4コマ目）の真ん中：C は浅く閉じるだけ、D は閉じた口。
 const at=4.5/SHAPE_RATE-lead;
 assert.notEqual(mouthFor(byId('C'),speech,shown,at,lead).mouth,'closed');
 assert.equal(mouthFor(byId('D'),speech,shown,at,lead).mouth,'closed');
 // 開いているコマは C と同じ。
 const open=6.5/SHAPE_RATE-lead;
 assert.deepEqual(pick(mouthFor(byId('D'),speech,shown,open,lead)),pick(mouthFor(byId('C'),speech,shown,open,lead)));
});

test('音声が終わったら、どの合わせ方でも口は閉じる（A は今の口のまま）',()=>{
 for(const id of ['B','C','D'])assert.equal(mouthFor(byId(id),speech,shown,speech.duration+.01,.15).mouth,'closed',id);
});

test('話していないとき（speech なし）は今の口のまま',()=>{
 for(const v of VARIANTS)assert.deepEqual(mouthFor(v,null,shown,0,.15),shown);
});
