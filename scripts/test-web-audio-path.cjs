/* The audio path of the browser phone (frontend/src/lib/audioPath.ts): the remote stream stays
   the same object while its track is the same, and the level meters repaint at most ten times a
   second. The real TypeScript module is bundled in memory with esbuild and evaluated in a bare
   vm context; later groups read the sources as text to guard the wiring between them. */
'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createRequire}=require('node:module');
const frontend=path.resolve(__dirname,'../frontend');
const esbuild=createRequire(path.join(frontend,'package.json'))('esbuild');

/** Bundle one frontend module and evaluate it in a bare context. */
function load(entry){
 const bundle=esbuild.buildSync({entryPoints:[path.join(frontend,entry)],bundle:true,write:false,format:'cjs',platform:'browser'}).outputFiles[0].text;
 const module={exports:{}};
 vm.runInNewContext(bundle,{module,exports:module.exports},{filename:entry});
 return module.exports;
}
const audioPath=load('src/lib/audioPath.ts');
const source=entry=>fs.readFileSync(path.join(frontend,entry),'utf8');
const occurrences=(text,needle)=>text.split(needle).length-1;
/** A MediaStream stand-in: the helpers only ask it for its audio tracks. */
const stream=(...ids)=>({getAudioTracks:()=>ids.map(id=>({id}))});

// ── sameAudioTracks ────────────────────────────────────────────────────────
test('two streams around the same audio track are the same audio',()=>{
 assert.equal(audioPath.sameAudioTracks(stream('t1'),stream('t1')),true);
 // Order does not matter, and nothing else of the stream object does.
 assert.equal(audioPath.sameAudioTracks(stream('t1','t2'),stream('t2','t1')),true);
});
test('another track is another stream, and so is a track more or less',()=>{
 assert.equal(audioPath.sameAudioTracks(stream('t1'),stream('t2')),false);
 assert.equal(audioPath.sameAudioTracks(stream('t1'),stream('t1','t2')),false);
 assert.equal(audioPath.sameAudioTracks(stream('t1','t2'),stream('t1')),false);
});
test('nothing is the same as nothing: a missing stream, or one without audio, never keeps the old one',()=>{
 assert.equal(audioPath.sameAudioTracks(null,stream('t1')),false);
 assert.equal(audioPath.sameAudioTracks(stream('t1'),null),false);
 assert.equal(audioPath.sameAudioTracks(stream(),stream()),false);
 assert.equal(audioPath.sameAudioTracks(undefined,undefined),false);
});

// ── levelShouldPublish ─────────────────────────────────────────────────────
test('a meter repaints at most ten times a second',()=>{
 const {LEVEL_PUBLISH_MS}=audioPath;
 assert.equal(LEVEL_PUBLISH_MS,100);
 assert.equal(audioPath.levelShouldPublish(1000,1050,20,80),false);
 assert.equal(audioPath.levelShouldPublish(1000,1099,20,80),false);
 assert.equal(audioPath.levelShouldPublish(1000,1100,20,80),true);
});
test('a value the bar would show the same is not published, however late',()=>{
 assert.equal(audioPath.levelShouldPublish(1000,5000,37,37),false);
 // The drop back to silence after speech is a change and is published.
 assert.equal(audioPath.levelShouldPublish(1000,5000,37,0),true);
});

// ── wiring ─────────────────────────────────────────────────────────────────
test('the phone keeps a reported stream whose audio track is the same (useWebPhone)',()=>{
 const hook=source('src/hooks/useWebPhone.ts');
 assert.equal(occurrences(hook,'sameAudioTracks(current, stream) ? current : stream'),1);
 assert.equal(occurrences(hook,'phone.acceptIncomingCall(acceptRemoteStream)'),1);
 assert.equal(occurrences(hook,'phone.makeCall(target, acceptRemoteStream)'),1);
 // No report replaces the stream blindly any more.
 assert.equal(occurrences(hook,'setRemoteStream(stream)'),0);
});
test('the meters set state only when the bar would look different (useAudioLevels)',()=>{
 const hook=source('src/hooks/useAudioLevels.ts');
 assert.equal(occurrences(hook,'levelShouldPublish(publishedAt, now, shownPercent, percent)'),1);
 // The initial silence, the repaint behind the guard, and the silence of the cleanup: never one per frame.
 assert.equal(occurrences(hook,'setLevel('),3);
 assert.equal(occurrences(hook,'setLevel(smoothed'),0);
});
