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

test('口の形は1/24秒ごと。無音は閉じた口、声は母音の口',()=>{
 const {channels,rate}=fixture('a');
 const silence=new Float32Array(Math.round(rate*.2));
 const joined=new Float32Array(silence.length+channels[0].length);
 joined.set(silence);joined.set(channels[0],silence.length);
 const shapes=mouthShapes([joined],rate);
 assert.equal(SHAPE_RATE,24);
 assert.equal(shapes.length,Math.ceil(joined.length/(rate/24)));
 assert.ok(shapes.slice(0,4).every(s=>s==='closed'));
 assert.ok(shapes.slice(6,-1).filter(s=>s==='a').length>=shapes.slice(6,-1).length*.8,shapes.join(','));
});

test('1コマだけの形は前の形で埋め、細かいパクパクを抑える',()=>{
 assert.deepEqual(smoothShapes(['closed','closed','a','a','o','a','a','closed','a','a']),['closed','closed','a','a','a','a','a','a','a','a']);
 // 2コマ以上続く形と、長い無音は残す
 assert.deepEqual(smoothShapes(['a','a','i','i','closed','closed','u','u']),['a','a','i','i','closed','closed','u','u']);
 // 先頭の1コマは次の形に合わせる
 assert.deepEqual(smoothShapes(['e','a','a']),['a','a','a']);
});

test('再生位置から口の形を引く。範囲外と負の位置は閉じた口',()=>{
 const shapes=['a','i','u'];
 assert.equal(shapeAt(shapes,1/24+.001),'i');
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
