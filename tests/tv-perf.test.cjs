'use strict';
// TV画面・CRT描画・チャット画面の最適化で、見える結果（送信・DOM の値の変化・コマごとの描画状態）が
// 改修前と同じであること、同じ値の書き込み・レイアウトの強制・uniform の再設定が減ったことを確かめる。
// 期待値（GOLDEN）は改修前（HEAD 95c8dd5a48a9 + タスク0・1）のコードで bench/tv.bench.cjs の台本を動かした結果の要約。

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const b=require('../bench/tv.bench.cjs');

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,16);
const GOLDEN={
 tv:{
   preview:{sends:'9c2db933c52053a7',changes:'feaf157f883920ac',nsends:22,nchanges:3},
   suspended:{sends:'9c2db933c52053a7',changes:'f8d459847a9f2a80',nsends:22,nchanges:3},
   fixed:{sends:'4ec22e40dbec907c',changes:'d910602569515bd3',nsends:27,nchanges:10},
 },
 crt:{video:'6c17c305767a08d4',still:'08ae26e10578ab7f',avatar:'2ba59e172dec0108'},
 chat:'b888f0578ccde941',
 health:{confirmed:'372be27d1c4fa4ee',live:'926a825277ab85f6'},
};
// 同じ値の書き込みがないこと：要素ごとの書き込み回数が、値が変わった回数と同じ。
function assertNoRedundantWrites(dom,label){
 const changed={};for(const [id,prop] of dom.changes)changed[id+'.'+prop]=(changed[id+'.'+prop]||0)+1;
 for(const [key,count] of Object.entries(dom.writes))assert.equal(count,changed[key]||0,`${label}: ${key} に同じ値が ${count-(changed[key]||0)} 回書かれた`);
}

for(const kind of ['preview','suspended','fixed']){
 test(`tv-controller（${kind}）：送信と画面の値の変化は改修前と同じ`,async()=>{
   const h=await b.tvScenario(kind,{steps:400});
   assert.deepEqual({sends:digest(h.sends),changes:digest(h.dom.changes),nsends:h.sends.length,nchanges:h.dom.changes.length},GOLDEN.tv[kind]);
 });
 test(`tv-controller（${kind}）：tick ごとに同じ文字列・同じチェックを DOM に書かない`,async()=>{
   const h=await b.tvScenario(kind,{steps:400});
   assertNoRedundantWrites(h.dom,kind);
 });
}

test('tv-controller：tick の間隔（25ms）と ping の間隔（500ms）は変わらない',()=>{
 const src=b.read('web/tv-controller.js');
 assert.match(src,/setInterval\(tick,25\)/);
 assert.match(src,/send\(\{type:'ping'\}\);\},500\)/);
});

for(const mode of ['video','still','avatar']){
 test(`CRT（${mode}）：コマごとのテクスチャの中身・uniform・viewport は改修前と同じ`,()=>{
   assert.equal(digest(b.crtScenario(mode).trace),GOLDEN.crt[mode]);
 });
 test(`CRT（${mode}）：ResizeObserver がなくても同じ描画になる`,()=>{
   assert.equal(digest(b.crtScenario(mode,{resizeObserver:false}).trace),GOLDEN.crt[mode]);
 });
}

test('CRT：毎コマ getBoundingClientRect を呼ばない（ResizeObserver の寸法を使う）',()=>{
 const c=b.crtHarness({mode:'video'});
 c.frame(300);
 assert.ok(c.counts.rect<=1,`getBoundingClientRect が ${c.counts.rect} 回`);
});

test('CRT：大きさが変わったら、次のコマで canvas・viewport・resolution が新しい寸法になる',()=>{
 const c=b.crtHarness({mode:'video',record:true});
 c.frame(3);
 assert.deepEqual([c.canvas.width,c.canvas.height],[800,600]);
 c.resize(1000,500);c.deliverResize();c.frame();
 assert.deepEqual([c.canvas.width,c.canvas.height],[1000,500]);
 assert.deepEqual(c.uniformState.get('#viewport'),[1000,500]);
 assert.deepEqual(c.uniformState.get('resolution'),[1000,500]);
});

test('CRT：大きさが 0 の間は描かない',()=>{
 const c=b.crtHarness({mode:'video'});
 c.resize(0,0);c.deliverResize();c.frame(5);
 assert.equal(c.counts.draw,0);
 c.resize(640,480);c.deliverResize();c.frame();
 assert.equal(c.counts.draw,1);
});

test('CRT：uniform は値が変わったときだけ設定する（毎コマ変わるのは frameTime だけ）',()=>{
 const c=b.crtHarness({mode:'video'});
 c.frame(2);
 const before=c.counts.uniform;
 c.frame(100);
 assert.equal(c.counts.uniform-before,100);
 assert.equal(c.uniformState.get('frameTime')[0],c.now/1000);
 c.setState({curvature:12});c.frame();
 assert.equal(c.counts.uniform-before,102);
 assert.deepEqual(c.uniformState.get('curvature'),[.12]);
});

test('CRT：静止画は新しい画像のときだけテクスチャを転送する',()=>{
 const c=b.crtHarness({mode:'still'});
 c.frame(60);
 assert.equal(c.counts.texImage,2);// 初期化の 1x1 黒 + 静止画1回
 c.ctx.mediaGeneration++;c.still.src='next.png';c.frame(10);
 assert.equal(c.counts.texImage,3);
});

test('CRT：アバターの canvas は frameVersion が変わったときだけ転送する',()=>{
 const c=b.crtHarness({mode:'avatar'});
 c.frame(90);
 assert.equal(c.counts.texImage,1+1+30);
});

test('chat-bridge：画面の値の変化は改修前と同じで、同じ文字列を書かない',()=>{
 const {h}=b.chatScenario({seconds:60});
 assert.equal(digest(h.dom.changes),GOLDEN.chat);
 assertNoRedundantWrites(h.dom,'chat');
});

test('chat-bridge：終わった発話が溜まり続けない（長時間稼働）',()=>{
 const {h}=b.chatScenario({terminal:2000,active:3,seconds:3});
 assert.equal(h.log.children.filter(r=>!r.removed).length,40);
});

for(const live of [false,true]){
 test(`index.html の health（${live?'live':'confirmed'}）：表示の変化は改修前と同じで、同じ値を書かない`,async()=>{
   const h=b.healthHarness({liveTps:live});
   await h.poll(50);
   assert.equal(digest(h.dom.changes),GOLDEN.health[live?'live':'confirmed']);
   assertNoRedundantWrites(h.dom,'health');
 });
}

test('スクリプトの ?v= は変更した js の分だけ上がっている',()=>{
 const tv=b.read(b.TV_HTML),index=b.read('web/index.html');
 assert.match(tv,/web\/avatar-core\.js\?v=42"/);
 assert.match(tv,/web\/avatar-player\.js\?v=30"/);
 assert.match(tv,/web\/tv-controller\.js\?v=18"/);
 assert.match(tv,/web\/playback-core\.js\?v=2"/);
 assert.match(index,/\/web\/chat-bridge\.js\?v=5"/);
});
