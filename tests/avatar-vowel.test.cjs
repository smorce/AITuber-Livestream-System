const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');
const path=require('path');
const {vowelOf,mouthShapes,smoothShapes,shapeAt,SHAPE_RATE}=require('../web/avatar-core.js');

// 16bit PCM の WAV をチャンネルごとの Float32Array にする。
function readWav(file){
 const b=fs.readFileSync(file);let o=12,rate,channels,data;
 while(o<b.length){const id=b.toString('ascii',o,o+4),n=b.readUInt32LE(o+4);if(id==='fmt '){channels=b.readUInt16LE(o+10);rate=b.readUInt32LE(o+12);}if(id==='data')data=b.subarray(o+8,o+8+n);o+=8+n+(n&1);}
 const length=data.length/2/channels;
 const out=Array.from({length:channels},()=>new Float32Array(length));
 for(let i=0;i<length;i++)for(let c=0;c<channels;c++)out[c][i]=data.readInt16LE((i*channels+c)*2)/32768;
 return {channels:out,rate};
}
const fixture=name=>readWav(path.join(__dirname,'fixtures/vowels',name+'.wav'));

test('読み上げの声（Speech.cpp）で伸ばした母音を、その母音と判定する',()=>{
 for(const vowel of ['a','i','u','e','o']){
  const {channels,rate}=fixture(vowel);
  const len=Math.round(rate*.04);
  const got=[];
  for(let start=0;start+len<=channels[0].length;start+=len)got.push(vowelOf(channels[0].subarray(start,start+len),rate));
  const hits=got.filter(v=>v===vowel).length;
  assert.ok(hits/got.length>=.8,`${vowel}: ${got.join('')}`);
 }
});

// 母音 a の録音を、区間ごとに音量(dB)を変えてつなぐ。
function shaped(parts){
 const {channels,rate}=fixture('a'),src=channels[0],out=[];
 for(const [seconds,db] of parts){
  const n=Math.round(rate*seconds),gain=db===null?0:Math.pow(10,db/20);
  for(let i=0;i<n;i++)out.push(src[(out.length)%src.length]*gain);
 }
 return {signal:Float32Array.from(out),rate};
}
const VOWEL=s=>['a','i','u','e','o'].includes(s);
// 母音（開いた口）が続く長さの一覧。
const runs=shapes=>shapes.map(s=>VOWEL(s)?'o':'.').join('').split('.').filter(Boolean).map(r=>r.length);

test('口の形は1/24秒ごと。無音は閉じた口、声は母音の口',()=>{
 const {channels,rate}=fixture('a');
 const silence=new Float32Array(Math.round(rate*.25));
 const joined=new Float32Array(silence.length+channels[0].length);
 joined.set(silence);joined.set(channels[0],silence.length);
 const shapes=mouthShapes([joined],rate);
 assert.equal(SHAPE_RATE,24);
 assert.equal(shapes.length,Math.ceil(joined.length/(rate/24)));
 assert.ok(shapes.slice(0,4).every(s=>s==='closed'));
 const voiced=shapes.slice(8,-1).filter(VOWEL);
 assert.ok(voiced.filter(s=>s==='a').length>=voiced.length*.8,shapes.join(','));
});

test('深い谷（前後より12dB以上低い）では、半分の口をはさんでゆっくり閉じる',()=>{
 const {signal,rate}=shaped([[3/24,0],[1/24,-14],[3/24,0]]);
 const shapes=mouthShapes([signal],rate);
 assert.deepEqual(shapes.slice(1,4).map(s=>VOWEL(s)?'o':s),['o','half','closed'],shapes.join(','));
 assert.ok(shapes.slice(4,7).every(s=>s!=='closed'),shapes.join(','));
});

test('話し終わり（無音）の前も、半分の口をはさんで閉じる',()=>{
 const {signal,rate}=shaped([[4/24,0],[4/24,null]]);
 const shapes=mouthShapes([signal],rate);
 assert.deepEqual(shapes.map(s=>VOWEL(s)?'o':s),['o','o','o','half','closed','closed','closed','closed'],shapes.join(','));
});

test('浅い谷（前後より5〜12dB低い）は閉じきらず、半分の口にする',()=>{
 const {signal,rate}=shaped([[2/24,0],[1/24,-6],[2/24,0]]);
 assert.equal(mouthShapes([signal],rate)[2],'half');
});

test('声が続いても開きっぱなしにしない：開くのは4コマまで、間は半分の口（1秒に5〜6回パクパク）',()=>{
 const {signal,rate}=shaped([[1,0]]);
 const shapes=mouthShapes([signal],rate);
 assert.ok(runs(shapes).every(n=>n>=1&&n<=4),shapes.join(','));
 assert.ok(!shapes.includes('closed'),shapes.join(','));
 let opens=0;shapes.forEach((s,i)=>{if(VOWEL(s)&&(i===0||!VOWEL(shapes[i-1])))opens++;});
 assert.ok(opens>=5&&opens<=6,`${opens}: ${shapes.join(',')}`);
});

test('開きっぱなしをすぼめる位置は、決まったコマではなく、その範囲でいちばん声の小さいコマ（音の切れ目）',()=>{
 const {signal,rate}=shaped([[3/24,0],[1/24,-3],[6/24,0]]);
 const shapes=mouthShapes([signal],rate);
 assert.equal(shapes[3],'half',shapes.join(','));
 assert.ok(shapes.slice(0,3).every(VOWEL),shapes.join(','));
});

test('小さい口（い・え・う）は細かく開け閉めしない：半分ははさまず、1コマだけの閉じは前後の小さい口が2コマ以上のときだけ',()=>{
 const {settleSmallMouths}=require('../web/avatar-core.js');
 assert.deepEqual(settleSmallMouths(['e','e','half','closed']),['e','e','e','closed']);
 assert.deepEqual(settleSmallMouths(['u','u','half','u','u']),['u','u','u','u','u']);
 assert.deepEqual(settleSmallMouths(['i','i','i','half']),['i','i','i','i']);
 // 1コマだけの閉じは、前後の小さい口がどちらも2コマ以上続くときだけ残す
 assert.deepEqual(settleSmallMouths(['u','u','closed','e','e','e']),['u','u','closed','e','e','e']);
 assert.deepEqual(settleSmallMouths(['a','u','closed','e','e','e']),['a','u','u','e','e','e']);
 assert.deepEqual(settleSmallMouths(['u','u','closed','e','closed','closed']),['u','u','u','u','closed','closed']);
 assert.deepEqual(settleSmallMouths(['u','u','closed','closed','e','e']),['u','u','closed','closed','e','e']);
 // 1コマだけ開く口は、後ろの閉じた口が2コマ以上続くときは2コマに伸ばす（一瞬だけ開く口は震えに見える）
 assert.deepEqual(settleSmallMouths(['closed','u','closed','closed','closed']),['closed','u','u','closed','closed']);
 // 小さい口どうしの形の切り替えは、3コマ以上続くときだけ（う→え→う のような短い切り替えはまとめる）
 assert.deepEqual(settleSmallMouths(['u','u','e','e','u','u']),['u','u','u','u','u','u']);
 assert.deepEqual(settleSmallMouths(['u','u','e','e','e','closed']),['u','u','e','e','e','closed']);
 // 大きい口（あ・お）は今までどおり：半分をはさんでゆっくり閉じ、1コマの閉じでもパクパクする
 assert.deepEqual(settleSmallMouths(['a','a','half','closed','o','o','half','u']),['a','a','half','closed','o','o','half','u']);
 assert.deepEqual(settleSmallMouths(['a','a','closed','a','a']),['a','a','closed','a','a']);
});

test('1コマだけの母音は前の母音で埋める。閉じた口と半分の口は1コマでも残す',()=>{
 assert.deepEqual(smoothShapes(['closed','closed','a','a','o','a','a','closed','a','a']),['closed','closed','a','a','a','a','a','closed','a','a']);
 assert.deepEqual(smoothShapes(['a','a','i','i','closed','closed','u','u']),['a','a','i','i','closed','closed','u','u']);
 assert.deepEqual(smoothShapes(['a','a','half','a','a','half','closed']),['a','a','half','a','a','half','closed']);
 assert.deepEqual(smoothShapes(['half','e','a','a']),['half','a','a','a']);
 // 先頭の1コマは次の形に合わせる
 assert.deepEqual(smoothShapes(['e','a','a']),['a','a','a']);
});

test('再生位置から口の形を引く。範囲外と負の位置は閉じた口',()=>{
 const shapes=['a','i','u'];
 assert.equal(shapeAt(shapes,1/SHAPE_RATE+.001),'i');
 assert.equal(shapeAt(shapes,-.1),'closed');
 assert.equal(shapeAt(shapes,1),'closed');
});

test('呼吸：4秒周期で、下端を中心に1〜1.006倍に大きさを変える（端に隙間が出ないよう1倍未満にしない。1000段階に丸める）',()=>{
 const {breathAt}=require('../web/avatar-core.js');
 assert.equal(breathAt(0),1);
 assert.equal(breathAt(2),1.006);
 assert.equal(breathAt(4),1);
 for(let t=0;t<4;t+=.1)assert.ok(breathAt(t)>=1);
});
