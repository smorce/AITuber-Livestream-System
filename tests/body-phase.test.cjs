const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const source=require('node:fs').readFileSync('web/avatar-player.js','utf8');
const phase=vm.runInNewContext('('+source.slice(source.indexOf('function bodyPhase('),source.indexOf('function phaseRenderer('))+')');
test('96→60の位相差だけを吸収して前の絵は半分以下にする',()=>{
 const el={},clip={};
 let prev;
 const positions=[];
 for(const [j,i] of [0,2,3,5,6,8,10,11,13,14,16].entries()){
  const p=phase(prev,el,clip,i,j*1000/60,1);
  assert.ok(p.weight>=0&&p.weight<=.5);
  positions.push(i-p.weight*(i-(prev?.i??0)));
  prev=p;
 }
 const delta=positions.slice(2).map((x,j)=>x-positions[j+1]);
 assert.ok(Math.max(...delta)-Math.min(...delta)<.5);
});
test('切り替え・逆行・停止・3枚以上の飛びは混合しない',()=>{
 const el={},clip={},p=phase(null,el,clip,8,0,1);
 for(const args of [[{},clip,10,16],[el,{},10,16],[el,clip,7,16],[el,clip,8,16],[el,clip,10,100],[el,clip,11,16]]){
  assert.equal(phase(p,...args,1).weight,0);
 }
});
