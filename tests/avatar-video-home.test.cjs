const {test}=require('node:test');
const assert=require('node:assert/strict');
const {homeReturn,videoSeek,HOME_GRACE}=require('../web/avatar-core.js');

const graph={home:'待機',clips:[{from:'待機',to:'腕組み'},{from:'腕組み',to:'腕組み'},{from:'腕組み',to:'待機'}]};
const plan=[{clip:0,start:0,end:1,offset:0},{clip:1,start:1,end:3,offset:1,hold:true},{clip:2,start:3,end:4.5,offset:.5}];

test('音声が終わった後の、待機へ戻る最後の区間だけを戻りとみなす',()=>{
 assert.deepEqual(homeReturn(graph,plan,3.5,true),{done:false});
 assert.deepEqual(homeReturn(graph,plan,4.6,true),{done:true});
 // 音声の途中・戻りの区間の前・止めている区間・待機へ戻らない区間では使わない。
 assert.equal(homeReturn(graph,plan,3.5,false),null);
 assert.equal(homeReturn(graph,plan,2,true),null);
 assert.equal(homeReturn(graph,[plan[0],{...plan[2],hold:true}],3.5,true),null);
 assert.equal(homeReturn(graph,plan.slice(0,1),.5,true),null);
});

test('戻りの区間で再生器が遅れているときだけ、前へ大きく飛ばない',()=>{
 assert.equal(videoSeek(.8,{homing:true},.5),false);
 // 通常の発話中・進みすぎ・意図的なスキップ（使う範囲より前）は今までどおり飛ぶ。
 assert.equal(videoSeek(.8,{homing:false},.5),true);
 assert.equal(videoSeek(-.8,{homing:true},.5),true);
 assert.equal(videoSeek(.1,{homing:true,skips:true},.5),true);
 assert.equal(videoSeek(.3,{homing:false},.5),false);
 assert.equal(HOME_GRACE,.5);
});
