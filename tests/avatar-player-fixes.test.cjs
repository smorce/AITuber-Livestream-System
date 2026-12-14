'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {setImmediate:nextTurn}=require('node:timers/promises');
const vm=require('node:vm');
const {mouthPoseAt}=require('../web/avatar-core.js');

const manifestUrl='https://avatar.test/manifest.json';
const videosUrl=new URL('videos/videos.json',manifestUrl).href;
const firstUrl=new URL('closed.png',videosUrl).href;
const nextUrl=new URL('open.png',videosUrl).href;
const manifest={size:{width:20,height:20},background:'background.png',videos:'videos/videos.json',
 faces:{neutral:{mouth:{x:0,y:0,width:10,height:10},mouths:{closed:'closed.png',half:'half.png',open:'open.png'}}},
 poses:{neutral:{face:'neutral'}},
};
const graph={mouths:{closed:'closed.png',open:'open.png'},clips:[{file:'idle.mp4',from:'idle',to:'idle'}],home:'idle',keyframes:{idle:[]}};
const coreSource=readFileSync(require.resolve('../web/avatar-core.js'),'utf8');
const playerSource=readFileSync(require.resolve('../web/avatar-player.js'),'utf8');

function harness(failLaterImage){
 const images=new Map(),warnings=[],timers=[];
 const context=vm.createContext({
   URL,location:{href:manifestUrl},window:{},
   fetch:async url=>({ok:true,json:async()=>structuredClone(String(url)===manifestUrl?manifest:graph)}),
   console:{warn:message=>warnings.push(message)},
   setTimeout(fn,ms){return timers.push({fn,ms});},
   document:{createElement(type){
     assert.equal(type,'canvas');
     return {getContext:()=>({setTransform(){},clearRect(){},drawImage(){}})};
   }},
   Image:class{
     decode(){return Promise.resolve();}
     set src(url){
       images.set(url,this);
       if(url===firstUrl)return;
       if(url===nextUrl){
         if(failLaterImage)queueMicrotask(()=>this.onerror());
         return;
       }
       queueMicrotask(()=>this.onload());
     }
   },
 });
 vm.runInContext(coreSource,context,{filename:'avatar-core.js'});
 vm.runInContext(playerSource,context,{filename:'avatar-player.js'});
 return {player:context.window.AITuberAvatarPlayer,images,warnings,timers};
}

for(const [scenario,failLaterImage] of [['応答しない',false],['先に失敗する',true]]){
 test(`後続の動画口画像が${scenario}場合も、先頭の失敗で静止画に切り替わる`,async()=>{
   const {player,images,warnings,timers}=harness(failLaterImage);
   let character;
   const loaded=player.load(manifestUrl).then(value=>{character=value;});
   await nextTurn();
   assert.equal(character,undefined,'Loading settled before the first image finished');
   assert.deepEqual(warnings,[]);
   assert.ok(images.has(firstUrl));
   images.get(firstUrl).onerror();
   // 画像のコールバックから生じるマイクロタスクだけを消化する。偽タイマーは進めない。
   await nextTurn();
   assert.ok(character,'Loading did not settle after the first image failed');
   await loaded;
   assert.equal(character.video,null);
   assert.deepEqual(warnings,[firstUrl+'（静止画で話します）']);
   assert.deepEqual(timers,[]);
   const state=player.frameState({character},-Infinity,0);
   assert.equal(player.render(character,state).frameVersion,1);
 });
}

for(const time of [NaN,undefined]){
 test(`mouthPoseAt は時刻 ${time} に対し 95c8dd5 と同じ TypeError を投げる`,()=>{
   const track={fps:24,frames:[[100,200,0,1],[101,202,1,1.1]]};
   assert.throws(()=>mouthPoseAt(track,time),TypeError);
 });
}
