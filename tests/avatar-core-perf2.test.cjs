const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {test}=require('node:test');
const bench=require('../bench/avatar_core.bench.cjs');
const core=require('../web/avatar-core.js');
const golden=require('./fixtures/avatar-core-perf-golden.json').cases;

// 公開 API を変えずに、各タグの直後の状態とキーを列挙順のまま観測する。
function inspectCore(observe,expose=''){
  const source=readFileSync(require.resolve('../web/avatar-core.js'),'utf8');
  const checkpoint='states=[...next.values()];';
  assert.ok(source.includes(checkpoint),'Missing videoChain state checkpoint');
  const loaded={};
  new Function('module','observe',source
    .replace(checkpoint,checkpoint+'observe(next);')
    .replace('module.exports=api','module.exports={...api'+expose+'}'))(loaded,observe);
  return loaded.exports;
}

// 既存ゴールデンと同じ表記で、列挙順と数値を保持する。±0、NaN、Infinity も区別する。
function canon(value){
  if(typeof value==='number')return Object.is(value,-0)?'-0':String(value);
  if(value===null||typeof value!=='object')return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(canon).join(',')+']';
  return '{'+Object.entries(value).map(([key,v])=>JSON.stringify(key)+':'+canon(v)).join(',')+'}';
}
const sha256=text=>createHash('sha256').update(text).digest('hex');

test('videoChain の各タグの状態と最終予定は文字列キー版とビット一致する',()=>{
  const states=[];
  const observed=inspectCore(next=>{
    for(const key of next.keys())assert.ok(Number.isSafeInteger(key),'Expected a numeric state key');
    states.push([...next.values()]);
  });
  const graph=bench.loadGraph();
  // B 取り込み直後の d2cbd26 で、各タグの順序付き状態と最終予定を記録した。
  const boundary=[{gesture:'wave',anchor:1.0005},{gesture:'think',anchor:3.0015},{gesture:'shy',anchor:5.0005}];
  const cases=[
    [60,bench.cuesFor(20,60,30),'efb1df07c0ab2241217927663f0e95cb00422d7fdb0032c81c1a5fda61ca7cd7'],
    [8,boundary,'59365d4e7cc3af8a6954d32007fab3963bb9ec03d97b96ba906845ff20e8f3b5'],
    [1010,boundary.map(cue=>({...cue,anchor:cue.anchor+1000})),'29cc7968ebf2dcb34188dc3752468f43b0770a31520db92e8ca15bb0b178bae2'],
  ];
  for(const [duration,cues,expected] of cases){
    states.length=0;
    const plan=observed.videoPlan(graph,duration,cues);
    assert.equal(states.length,cues.length);
    assert.equal(sha256(canon([states,plan])),expected,`duration=${duration}`);
    if(duration===60){
      const output=canon(plan),reference=golden.videoPlan_20_60;
      assert.equal(output.length,reference.length);
      assert.equal(sha256(output),reference.sha256);
    }
  }
});

test('videoChain の数値キーは時刻の丸め境界で文字列キーと同じ同値関係を持つ',()=>{
  const {videoStateKeys}=inspectCore(()=>{},',videoStateKeys');
  const names=['A','B','0'];
  const boundary=[
    -1.0015,-1.0005,-1.0004,-.0015,-.0005,-.00049,-1e-7,-0,0,1e-7,.00049,.0005,.00051,
    .001,.00149,.0015,.00151,1,1.00049,1.0005,1.00051,1.001,1.0015,1.002,
  ];
  const long=[999.9995,1000,1000.00049,1000.0005,1000.00051,1000.0015,12345678.0005,12345678.0015];
  const huge=[-Infinity,Infinity,NaN,1e21,1e21+2**17,2**43,2**43+.002,Number.MAX_VALUE];
  for(const times of [boundary,[...boundary,...long],[...boundary,...long,...huge]]){
    const {baseOf,millis}=videoStateKeys(names,'home',times.map(anchor=>({anchor})));
    const keys=new Map(),byLegacy=new Map();
    for(const to of [...names,'home'])for(const time of times){
      const legacy=to+'|'+time.toFixed(3),key=baseOf(to)+millis(time);
      assert.ok(Number.isSafeInteger(key));
      if(keys.has(key))assert.equal(keys.get(key),legacy,'Numeric key collision');
      if(byLegacy.has(legacy))assert.equal(byLegacy.get(legacy),key,'Legacy key was split');
      keys.set(key,legacy);
      byLegacy.set(legacy,key);
    }
  }
});

test('mouthTrack のモノラル出力は -0 と NaN を含むときも平均化版とビット一致する',()=>{
  for(const rate of [24000,48000]){
    const voice=bench.speechChannels(rate,3,1)[0].slice();
    voice[0]=-0;
    voice[1]=NaN;
    voice.fill(-0,rate,rate+Math.round(rate/24));
    voice[2*rate]=NaN;
    for(const input of [voice,new Float32Array([-0,NaN,0]),new Float32Array(0)]){
      const reference=Array.from(input);
      for(const threshold of [undefined,-50,NaN]){
        // 通常の配列は旧版と同じく 0 から加算して Float32Array に格納する。
        const expected=core.mouthTrack([reference],rate,threshold);
        const actual=core.mouthTrack([input],rate,threshold);
        for(const field of ['shapes','openings']){
          assert.equal(actual[field].length,expected[field].length);
          actual[field].forEach((value,i)=>assert.ok(Object.is(value,expected[field][i]),`${rate}/${threshold}: ${field}[${i}]`));
        }
      }
    }
    assert.ok(Object.is(voice[0],-0));
    assert.ok(Object.is(voice[1],NaN));
  }
});
