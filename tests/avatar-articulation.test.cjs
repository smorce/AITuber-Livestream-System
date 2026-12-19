const {test}=require('node:test');
const assert=require('node:assert/strict');
const core=require('../web/avatar-core.js');

function voice(db){
 const x=Float32Array.from({length:db.length*2000},(_,i)=>Math.SQRT2*10**(db[Math.floor(i/2000)]/20)*Math.sin(i*2*Math.PI*240/48000));
 return {...core.videoMouthTrack([x],48000),duration:x.length/48000};
}

test('同じ絵でも、いは横長、うは狭く、おは縦長にする',()=>{
 const {widths,openings}=core.articulate(['i','i','u','u','o','o'],Array(6).fill(-15));
 assert.ok(widths[1]>widths[2]&&widths[2]<widths[4]);
 assert.ok(openings[4]>openings[2]&&openings[2]>openings[1]);
});

test('長音には周期を足さず、声が弱まった谷で狭め、休止と語尾は閉じる',()=>{
 const s=voice([-80,-15,-15,-15,-15,-15,-25,-15,-15,-15,-65,-70,-70]);
 const at=f=>core.mouthState(s,(f+.5)/24);
 assert.equal(at(0).mouth,'closed');
 assert.notEqual(at(1).mouth,'closed');
 assert.ok(Math.abs(at(2).opening-at(4).opening)<.001);
 assert.ok(at(6).opening<at(4).opening*.8);
 assert.equal(at(11).mouth,'closed');
 assert.equal(core.mouthState(s,s.duration).mouth,'closed');
});

test('1コマの谷は瞬きのように閉じ切らず、2コマの休止は閉じる',()=>{
 const s=voice([-12,-12,-90,-12,-12,-90,-90,-12,-12]);
 const at=f=>core.mouthState(s,(f+.5)/24);
 assert.notEqual(at(2).mouth,'closed');
 assert.ok(at(2).opening<at(1).opening);
 assert.equal(at(5).mouth,'closed');
 assert.equal(at(6).mouth,'closed');
});

test('24Hzのコマ内でも休止に入った後の口を残さない',()=>{
 const x=new Float32Array(12000);
 x.fill(.2,0,6300);
 const s={...core.videoMouthTrack([x],48000),duration:.25};
 assert.notEqual(core.mouthState(s,.128).mouth,'closed');
 assert.equal(core.mouthState(s,.155).mouth,'closed');
});

test('低確信の区間だけ音声方式を使い、強い母音の直後は閉鎖を浅くする',()=>{
 const x=Float32Array.from({length:48000},(_,i)=>.2*Math.sin(i*.03));
 const base=core.videoMouthTrack([x],48000);
 const result=core.videoMouthTrack([x],48000,[['na',0,.3,1],['mi',.3,.6,1],['a',.6,1,0]]);
 assert.equal(result.shapes[3],'a');
 assert.equal(result.shapes[10],'i');
 assert.equal(result.shapes[20],base.shapes[20]);
 // 60fpsのコマ間に閉鎖が落ちないよう、96Hzの2枠を確保する。
 assert.equal(result.quiet[26],0);
 assert.deepEqual([...result.quiet.slice(27,29)],[1,1]);
});

test('EとFは24Hz枠の途中の短い無音で次の母音を大きく先出ししない',()=>{
 const x=new Float32Array(24000).fill(.25);
 x.fill(0,10500,12000);
 for(const marks of [null,[['ka',0,.22,1],['ta',.25,.5,1]]]){
   const s={...core.videoMouthTrack([x],48000,marks),duration:.5};
   const at=t=>core.mouthState(s,t);
   assert.notEqual(at(.24).mouth,'closed');
   assert.ok(at(.24).opening<at(.27).opening*.55);
 }
});

test('破裂前に弱い有声音と無音を挟む場合、唇を二度開かない',()=>{
 const x=new Float32Array(24000);
 x.fill(.025,4800,7680);
 x.fill(.2,11520,16800);
 const s={...core.videoMouthTrack([x],48000,[['ba',.1,.35,1]]),duration:.5};
 assert.equal(core.mouthState(s,.13).mouth,'closed');
 assert.equal(core.mouthState(s,.29).mouth,'a');
});

test('谷で既に小さな口に縮小を重ねない',()=>{
 const s={duration:.25,shapes:Array(6).fill('i'),openings:Array(6).fill(.32),
   contour:new Float32Array(24).fill(.42)};
 assert.equal(core.mouthState(s,.1).opening,.32);
});

test('弱いあの直後に強いえが来ても縦横比が逆転しない',()=>{
 const t=core.articulate(['a','a','a','e','e','e'],[-23,-30,-29,-18,-16,-20]);
 assert.ok(t.openings[1]/t.widths[1]>t.openings[4]/t.widths[4]);
});

test('強い母音の後の息で開き直さず、次の発声は残す',()=>{
 const s=voice([-14,-15,-17,-33,-48,-36,-37,-38,-53,-70,-75,-20,-18]);
 assert.equal(core.mouthState(s,6.5/24).mouth,'closed');
 assert.notEqual(core.mouthState(s,11.5/24).mouth,'closed');
});
