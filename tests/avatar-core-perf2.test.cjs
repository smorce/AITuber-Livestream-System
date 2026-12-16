const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {test}=require('node:test');
const bench=require('../bench/avatar_core.bench.cjs');
const core=require('../web/avatar-core.js');

// 公開 API を変えずに、各タグの直後の状態とキーを列挙順のまま観測する。
// stringKeys を渡すと、videoStateKeys の代わりにその関数でキーを作る（数値キーにする前の表記）。
function inspectCore(observe,expose='',stringKeys=null){
  const source=readFileSync(require.resolve('../web/avatar-core.js'),'utf8');
  const checkpoint='states=[...next.values()];';
  assert.ok(source.includes(checkpoint),'Missing videoChain state checkpoint');
  let patched=source.replace(checkpoint,checkpoint+'observe(next);');
  if(stringKeys){
    const call='const {baseOf,millis}=videoStateKeys(names,home,sorted);';
    assert.ok(patched.includes(call),'Missing videoStateKeys call');
    patched=patched.replace(call,'const {baseOf,millis}=__stringKeys(names,home,sorted);');
  }
  const loaded={};
  new Function('module','observe','__stringKeys',patched
    .replace('module.exports=api','module.exports={...api'+expose+'}'))(loaded,observe,stringKeys??undefined);
  return loaded.exports;
}
// 数値キーにする前のキー：キーフレーム名 + '|' + 時刻の10進表記（toFixed(3)）。
const stringStateKeys=(names,home,cues)=>({baseOf:name=>String(name)+'|',millis:time=>time.toFixed(3)});

// 既存ゴールデンと同じ表記で、列挙順と数値を保持する。±0、NaN、Infinity も区別する。
function canon(value){
  if(typeof value==='number')return Object.is(value,-0)?'-0':String(value);
  if(value===null||typeof value!=='object')return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(canon).join(',')+']';
  return '{'+Object.entries(value).map(([key,v])=>JSON.stringify(key)+':'+canon(v)).join(',')+'}';
}
const sha256=text=>createHash('sha256').update(text).digest('hex');

test('videoChain の各タグの状態と最終予定は文字列キー版とビット一致する',()=>{
  const graph=bench.loadGraph();
  const numeric=[],legacy=[];
  const numericCore=inspectCore(next=>{
    for(const key of next.keys())assert.ok(Number.isSafeInteger(key),'Expected a numeric state key');
    numeric.push([...next.values()]);
  });
  const stringCore=inspectCore(next=>{
    for(const key of next.keys())assert.ok(typeof key==='string','Expected a string state key');
    legacy.push([...next.values()]);
  },'',stringStateKeys);
  // 時刻の丸め境界（.0005 秒）と、1000 秒を超えるアンカーも含める。
  const boundary=[{gesture:'wave',anchor:1.0005},{gesture:'think',anchor:3.0015},{gesture:'shy',anchor:5.0005}];
  const cases=[
    [60,bench.cuesFor(20,60,30)],
    [8,boundary],
    [1010,boundary.map(cue=>({...cue,anchor:cue.anchor+1000}))],
  ];
  for(const [duration,cues] of cases){
    numeric.length=0;legacy.length=0;
    const a=numericCore.videoPlan(graph,duration,cues);
    const b=stringCore.videoPlan(graph,duration,cues);
    assert.ok(numeric.length>0,`no checkpoint at ${duration}`);
    // 2026-12-16 のしゃべり待ち1.0倍化で予定は変わったが、キーの表記だけを変えた2つの実装は
    // 同じ状態・同じ予定を出す（ゴールデンのハッシュに依存せず、意図した変更の後も確かめられる）。
    assert.equal(canon(numeric),canon(legacy),`states duration=${duration}`);
    assert.equal(canon(a),canon(b),`plan duration=${duration}`);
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

// +0 から始め、各チャンネルを元の順で足すたびに Float32 に丸める。
function legacyStereoMix(channels){
  const mixed=new Float32Array(channels[0].length);
  for(const channel of channels){
    for(let i=0;i<mixed.length;i++)mixed[i]=mixed[i]+channel[i]/channels.length;
  }
  return mixed;
}

test('mouthTrack のステレオ出力は旧平均をモノラルに与えた出力とビット一致する',()=>{
  for(const rate of [24000,44100,48000]){
    const [left,right]=bench.speechChannels(rate,2.1,2,317);
    const specialLeft=left.slice(),specialRight=right.slice();
    specialLeft.set([-0,0,NaN],0);
    specialRight.set([-0,-0,1],0);
    specialRight[rate]=NaN;
    specialLeft.fill(-0,rate/2,rate);
    specialRight.fill(-0,rate/2,rate);
    const nearCancelLeft=new Float32Array(rate/4).fill(1);
    const nearCancelRight=new Float32Array(rate/4).fill(-1+2**-24);
    const tinyLeft=new Float32Array(rate/4).fill(3*2**-149);
    const tinyRight=new Float32Array(rate/4).fill(-(2**-149));
    const cases=[
      ['asymmetric',[left,right]],
      ['empty',[new Float32Array(0),right]],
      ['silent',[new Float32Array(rate/4),new Float32Array(rate/4)]],
      ['signed-zero-and-nan',[specialLeft,specialRight]],
      ['cancellation',[nearCancelLeft,nearCancelRight]],
      ['subnormal-rounding',[tinyLeft,tinyRight]],
      ['short-final-window',[new Float32Array(Math.round(rate*.51)).fill(.125),right]],
      ['usable-final-window',[new Float32Array(Math.round(rate*.53)).fill(.125),right]],
      ['short-right',[left,right.subarray(0,right.length-17)]],
      ['empty-right',[left,new Float32Array(0)]],
    ];
    for(const [name,channels] of cases){
      const mixed=legacyStereoMix(channels);
      for(const threshold of [undefined,-50,-900,NaN]){
        const label=`${name} at ${rate} Hz (threshold ${threshold})`;
        const expected=core.mouthTrack([mixed],rate,threshold);
        const actual=core.mouthTrack(channels,rate,threshold);
        assert.deepEqual(actual.shapes,expected.shapes,`${label}: shapes`);
        assert.deepEqual(
          new BigUint64Array(Float64Array.from(actual.openings).buffer),
          new BigUint64Array(Float64Array.from(expected.openings).buffer),
          `${label}: opening bits`,
        );
      }
    }
  }
});

// 第5便D：Float32Array の1・2チャンネル以外（3チャンネル以上・通常の配列）も、入力長の平均用配列を作らずに同じ出力を返す。
// 期待値は旧平均（+0 から各チャンネルを足すたびに Float32 に丸める）をモノラル経路に渡した出力と、改修前の実装で記録したハッシュ。
function trackHash(track){
  const bits=new BigUint64Array(Float64Array.from(track.openings).buffer);
  return sha256(track.shapes.join(',')+'|'+Array.from(bits,String).join(','));
}
test('mouthTrack の汎用平均経路は 48k/44.1k・端数長・3チャンネル・配列入力で旧平均とビット一致する',()=>{
  // 改修前（4b9ebf7）の実装で記録した、各入力の出力ハッシュ。
  const recorded={
    '48000/7.3/mono':'89244d7b5b4c09ec44f5f7c0acef6ff6b5b87def8300def5c532d072d56fbc47',
    '48000/7.3/stereo':'9ce5fd1a4b533876a1849ee944ecaeb316cff56be03614bbd8b7b338b35569fc',
    '48000/7.3/3ch':'c6a1962e184446cf0eb4c8e48c4a2f82240344507befbce074a0e4861567994b',
    '48000/7.3/array-stereo':'9ce5fd1a4b533876a1849ee944ecaeb316cff56be03614bbd8b7b338b35569fc',
    '44100/5.017/mono':'a40a7529fa65fd9f3a898aa4bf36c873e2e76440a70c52c9fc8c6df3d39bf44f',
    '44100/5.017/stereo':'af10cc4f9d0eff7ff019f45c3bdb1c205f4e5763c816514187038550a0bc7e6b',
    '44100/5.017/3ch':'7cba936246d21d9411d916fbb0a1bad74ec816ec7b4ee93c08d09b26c79a2550',
    '44100/5.017/array-stereo':'af10cc4f9d0eff7ff019f45c3bdb1c205f4e5763c816514187038550a0bc7e6b',
  };
  const seen={};
  for(const [rate,seconds] of [[48000,7.3],[44100,5.017]]){
    const [left,right]=bench.speechChannels(rate,seconds,2,523);
    const special=left.slice();
    special.set([-0,NaN,0],0);
    special.fill(-0,rate,rate+Math.round(rate/24));
    const cases={
      mono:[left],
      stereo:[left,right],
      '3ch':[left,right,special],
      'array-stereo':[Array.from(left),Array.from(right)],
    };
    const extra={
      'array-mono':[Array.from(special)],
      'mixed-types':[left,Array.from(right)],
      '4ch-short':[left,right,special,right.subarray(0,right.length-17)],
      '3ch-empty':[new Float32Array(0),right,left],
    };
    for(const [name,channels] of [...Object.entries(cases),...Object.entries(extra)]){
      for(const threshold of [undefined,-50]){
        const mixed=channels.length===1&&channels[0] instanceof Float32Array?channels[0]:legacyStereoMix(channels);
        const expected=core.mouthTrack([mixed],rate,threshold),actual=core.mouthTrack(channels,rate,threshold);
        const label=`${rate}/${seconds}/${name} (threshold ${threshold})`;
        assert.equal(actual.shapes.length,Math.ceil(channels[0].length*24/rate),label);
        assert.deepEqual(actual.shapes,expected.shapes,`${label}: shapes`);
        actual.openings.forEach((value,i)=>assert.ok(Object.is(value,expected.openings[i]),`${label}: openings[${i}]`));
        if(threshold===undefined&&name in cases)seen[`${rate}/${seconds}/${name}`]=trackHash(actual);
      }
    }
  }
  if(process.env.PRINT_TRACK_HASH)console.log(JSON.stringify(seen,null,2));
  assert.deepEqual(seen,recorded);
});
