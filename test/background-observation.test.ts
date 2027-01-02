import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BackgroundObservation, type BackgroundIdentity, observerRequestId, isObservationActive } from "../src/background-observation.js";

const counters={nullPolls:0,bridgedNullPolls:0,bridgedSpans:0,maxBridgedMs:0,nullEvents:0,
  initialUnavailable:0,desktopUnavailable:0,callbackErrors:0,observerErrors:0};
type Changes={provider?:number; diagnostic?:number; other?:number; ambiguous?:number};
async function fixture(t:TestContext, changes:Changes={}, patch:Record<string,unknown>={}, readyVersion=2, timed=true) {
  const root=await mkdtemp(join(tmpdir(),"bgobs-")), request=randomUUID(), binding="a".repeat(64);
  t.after(()=>rm(root,{recursive:true,force:true}));
  let tick=0, wall=1700000000000, launched=0, id:BackgroundIdentity|undefined;
  const dir=join(root,"background-observation",request), startedAt=wall;
  const ready=()=>({...id,observerVersion:readyVersion,...(timed ? {timingVersion:1} : {}),pid:551,startedAt,deadlineAt:startedAt+180_000});
  const launch=async(d:string,identity:BackgroundIdentity)=>{
    assert.equal(d,dir);
    launched++;
    id=identity;
    await writeFile(join(dir,"ready.json"),JSON.stringify(ready()),{flag:"wx"});
    return {pid:551,alive:()=>true};
  };
  let closed=false,permitStop=true;
  async function sleep(ms:number){
    tick+=ms; wall+=ms;
    if(!closed && permitStop && id){
      try{
        const stop=await readFile(join(dir,"stop.txt"),"utf8");
        const [runId,nonce,terminal]=stop.split("\n");
        assert.equal(runId,id.runId);
        const provider=changes.provider??0,diagnostic=changes.diagnostic??0,other=changes.other??0,ambiguous=changes.ambiguous??0;
        const entries=Object.entries({provider,observer:diagnostic,unrelated:other,ambient:ambiguous})
          .flatMap(([owner,n])=>Array.from({length:n},()=>({offsetMs:0,owner})));
        const f={...ready(),transitionTiming:{entries:entries.slice(0,96),omitted:Math.max(0,entries.length-96)},outcome:"stopped",cleanupVerified:true,nonce,terminalAt:Number(terminal),endedAt:wall,elapsedMs:wall-startedAt,
          samples:4,events:0,foreground:ambiguous?"unknown":provider+diagnostic+other?"changed":"stable",
          providerTransitions:provider,diagnosticTransitions:diagnostic,otherTransitions:other,ambiguousTransitions:ambiguous,
          passive:{...counters,version:2,providerTransitions:provider,observerTransitions:diagnostic,unrelatedTransitions:other,ambientTransitions:ambiguous,
            unclassifiedTransitions:0,desktopSwitches:0,unavailableSamples:0,coverageGaps:0},...patch};
        closed=true;
        await writeFile(join(dir,"final.json"),JSON.stringify(f),{flag:"wx"});
      }catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT") throw e;}
    }
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  const observer=()=>new BackgroundObservation(launch,()=>wall,sleep,()=>tick);
  const begin=(started=false)=>observer().begin(root,request,binding,started);
  const finish=()=>observer().finish(root,request,binding);
  return {root,dir,request,binding,launch,sleep,observer,begin,finish,startedAt,launches:()=>launched,
    now:()=>wall,mono:()=>tick,advance:(ms:number)=>{wall+=ms;tick+=ms;},permit:(v:boolean)=>{permitStop=v;}};
}

test("restart attaches to one armed observation and revalidates its original terminal",async t=>{
  const f=await fixture(t);
  const initial=await f.begin();
  assert.equal(initial.state,"observing");
  assert.deepEqual(await f.begin(true),initial);
  f.advance(100);
  const receipt=await f.finish();
  assert.equal(receipt.state,"completed");
  if(receipt.state==="completed"){
    assert.equal(receipt.classification,"unchanged");
    const bytes=await readFile(join(f.dir,"final.json"));
    assert.equal(receipt.nativeFinalSha256,createHash("sha256").update(bytes).digest("hex"));
  }
  assert.deepEqual(await f.finish(),receipt);
  assert.deepEqual(await f.begin(true),receipt);
  assert.equal(f.launches(),1);
});

test("two predispatch callers join a single armed process",async t=>{
  const f=await fixture(t);
  const [a,b]=await Promise.all([f.begin(),f.begin()]);
  assert.deepEqual(a,b);
  assert.equal(a.state,"observing");
  assert.equal(f.launches(),1);
});

test("late admission leaves a permanent missing-observer record",async t=>{
  const f=await fixture(t);
  assert.equal((await f.begin(true)).state,"unknown");
  assert.equal((await f.begin()).state,"unknown");
  assert.equal((await f.finish()).state,"unknown");
  assert.equal(f.launches(),0);
});

test("a dispatched contender arriving before readiness disqualifies later arming",async t=>{
  const f=await fixture(t);
  let entered!:()=>void,allow!:()=>void;
  const waiting=new Promise<void>(r=>{entered=r;}), unlock=new Promise<void>(r=>{allow=r;});
  const first=new BackgroundObservation(async(d,id)=>{entered();await unlock;return f.launch(d,id);},f.now,f.sleep,f.mono);
  const pending=first.begin(f.root,f.request,f.binding,false);
  await waiting;
  try {assert.equal((await f.begin(true)).state,"unknown");} finally {allow();}
  assert.equal((await pending).state,"unknown");
  assert.equal((await f.finish()).state,"unknown");
  assert.equal(f.launches(),1);
});

test("different binding cannot join or stop the original, late terminal cannot claim full coverage",async t=>{
  const f=await fixture(t);
  assert.equal((await f.begin()).state,"observing");
  assert.equal((await f.observer().begin(f.root,f.request,"b".repeat(64),true)).state,"unknown");
  assert.equal((await f.observer().finish(f.root,f.request,"b".repeat(64))).state,"unknown");
  await assert.rejects(readFile(join(f.dir,"stop.txt")),{code:"ENOENT"});
  f.advance(180_000);
  assert.equal((await f.finish()).state,"unknown");
  assert.equal((await f.begin(true)).state,"unknown");
  assert.equal(f.launches(),1);
});

test("a stopped or missing witness cannot be replaced on restart",async t=>{
  const f=await fixture(t);
  await f.begin();
  await rm(join(f.dir,"ready.json"));
  assert.equal((await f.begin(true)).state,"unknown");
  assert.equal((await f.finish()).state,"unknown");
  assert.equal(f.launches(),1);
});

test("failed native cleanup and missing detail cannot validate unchanged focus",async t=>{
  for(const patch of [{cleanupVerified:false},{passive:null},{nonce:randomUUID()},{samples:1},{elapsedMs:180_000}]){
    const f=await fixture(t,{},patch);
    await f.begin(); f.advance(100);
    assert.equal((await f.finish()).state,"unknown");
  }
});

test("bounded non-attributing transition classes survive the terminal exchange",async t=>{
  for(const [changes,want] of [
    [{other:2},"other"],[{provider:1},"provider"],[{diagnostic:1},"diagnostic"],[{ambiguous:1},"ambiguous"],
    [{other:1,provider:1},"ambiguous"]
  ] as const){
    const f=await fixture(t,changes);
    await f.begin();f.advance(250);
    const receipt=await f.finish();
    assert.equal(receipt.state,"completed");
    if(receipt.state==="completed") assert.equal(receipt.classification,want);
  }
});

test("terminal survives observer read timeout and restart without a second stop",async t=>{
  const f=await fixture(t);
  await f.begin();f.advance(200);f.permit(false);
  assert.equal((await f.finish()).state,"unknown");
  const stop=await readFile(join(f.dir,"stop.txt"),"utf8");
  assert.equal((await f.begin(true)).state,"unknown");
  f.permit(true);
  assert.equal((await f.begin(true)).state,"completed");
  assert.equal((await f.finish()).state,"completed");
  assert.equal(await readFile(join(f.dir,"stop.txt"),"utf8"),stop);
  assert.equal(f.launches(),1);
});

test("an early native final and a replay with altered native bytes are rejected",async t=>{
  const a=await fixture(t);
  await a.begin();
  await writeFile(join(a.dir,"final.json"),"{}");
  assert.equal((await a.finish()).state,"unknown");
  await assert.rejects(readFile(join(a.dir,"stop.txt")),{code:"ENOENT"});
  const b=await fixture(t);
  await b.begin(); b.advance(500);
  assert.equal((await b.finish()).state,"completed");
  const path=join(b.dir,"final.json");
  await writeFile(path,(await readFile(path,"utf8"))+" ");
  assert.equal((await b.begin(true)).state,"unknown");
});

test("an invalid request never creates an observation directory",async t=>{
  const f=await fixture(t);
  assert.equal((await f.observer().begin(f.root,"../test",f.binding,false)).state,"unknown");
  await assert.rejects(readFile(join(f.root,"background-observation","test","ready.json")),{code:"ENOENT"});
  assert.equal(f.launches(),0);
});

test("a valid native terminal with failed cleanup retains the observed transitions as incomplete evidence",async t=>{
  const f=await fixture(t,{other:2,provider:1},{cleanupVerified:false,foreground:"unknown"});
  await f.begin(); f.advance(100);
  const result=await f.finish();
  assert.equal(result.state,"unknown");
  if(result.state!=="unknown") assert.fail("Failed cleanup was accepted");
  assert.equal(result.reason,"native_cleanup_unverified");
  assert.equal(result.cleanupVerified,false);
  assert.equal(result.measured?.otherTransitions,2);
  assert.equal(result.measured?.providerTransitions,1);
  assert.equal(result.nativeFinalSha256,createHash("sha256").update(await readFile(join(f.dir,"final.json"))).digest("hex"));
  assert.deepEqual(JSON.parse(await readFile(join(f.dir,"receipt.json"),"utf8")),result);
  assert.deepEqual(await f.begin(true),result);
});

test("new observation requires a versioned parent and cannot downgrade at close", async t=>{
  const stale=await fixture(t,{}, {},1);
  assert.equal((await stale.begin()).state,"unknown");
  await assert.rejects(readFile(join(stale.dir,"armed.json")),{code:"ENOENT"});
  const f=await fixture(t,{}, {observerVersion:1});
  await f.begin(); f.advance(250);
  assert.equal((await f.finish()).state,"unknown");
});

const bridge={...counters, version:2,providerTransitions:0,observerTransitions:0,unrelatedTransitions:1,
  ambientTransitions:0,unclassifiedTransitions:0,desktopSwitches:0,unavailableSamples:0,coverageGaps:0,
  nullPolls:1,bridgedNullPolls:1,bridgedSpans:1,maxBridgedMs:32};
test("only a bounded event-confirmed gap between unrelated windows reopens as other",async t=>{
  const f=await fixture(t,{other:1},{events:1,passive:bridge});
  await f.begin(); f.advance(250);
  const r=await f.finish();
  assert.equal(r.state==="completed" && r.classification,"other");
  assert.deepEqual(await f.begin(true),r);
  assert.equal(f.launches(),1);
});
test("a null poll or native error cannot disappear into a successful result",async t=>{
  for(const patch of [{version:1},{nullPolls:2},{bridgedNullPolls:2},{bridgedSpans:0},{maxBridgedMs:33},
    {nullEvents:1},{desktopUnavailable:1},{initialUnavailable:1},{callbackErrors:1},{observerErrors:1},
    {nullPolls:5,bridgedNullPolls:5},{nullPolls:undefined},{callbackErrors:-1},{bridgedSpans:0.5}]){
    const f=await fixture(t,{other:1},{events:1,passive:{...bridge,...patch}});
    await f.begin(); f.advance(250);
    assert.equal((await f.finish()).state,"unknown",JSON.stringify(patch));
  }
  const noEvent=await fixture(t,{other:1},{passive:bridge});
  await noEvent.begin(); noEvent.advance(250);
  assert.equal((await noEvent.finish()).state,"unknown");
});
test("unresolved gaps remain ambiguous and cannot authorize background acceptance",async t=>{
  const f=await fixture(t,{other:1,ambiguous:1},{events:1,transitionTiming:{entries:[{offsetMs:0,owner:"unrelated"}],omitted:0},
    passive:{...bridge,nullPolls:2,unavailableSamples:1}});
  await f.begin();f.advance(250);
  const r=await f.finish();
  assert.equal(r.state==="completed" && r.classification,"ambiguous");
});

test("an uninstrumented launch cannot reserve a new interval",async t=>{
  const f=await fixture(t,{}, {},2,false);
  assert.equal((await f.begin()).state,"unknown");
  await assert.rejects(readFile(join(f.dir,"armed.json")),{code:"ENOENT"});
  assert.equal(f.launches(),1);
});

test("retain a switch to a provider and back through cleanup failure and reconnect",async t=>{
  for (const cleanupVerified of [true,false]) {
    const entries=[{offsetMs:13,owner:"provider"},{offsetMs:20,owner:"unrelated"}];
    const f=await fixture(t,{provider:1,other:1},{events:2,cleanupVerified,
      foreground:cleanupVerified?"changed":"unknown",transitionTiming:{entries,omitted:0}});
    await f.begin(); f.advance(100);
    const result=await f.finish();
    if (cleanupVerified) {
      assert.ok(result.state==="completed");
      assert.equal(result.classification,"ambiguous");
      assert.deepEqual(result.transitionTiming?.entries,entries);
    } else {
      assert.ok(result.state==="unknown");
      assert.equal(result.cleanupVerified,false);
      assert.deepEqual(result.measured?.transitionTiming?.entries,entries);
    }
    assert.deepEqual(await f.begin(true),result);
    assert.equal(f.launches(),1);
  }
});

test("timing cannot downgrade, hide, reclassify or reorder a transition, or leak private fields",async t=>{
  const a={offsetMs:10,owner:"provider"},b={offsetMs:55,owner:"unrelated"};
  const cases:Record<string,unknown>[]=[{timingVersion:undefined},{timingVersion:2},{transitionTiming:undefined},
    ...[[a],[b,a],[b,b],[a,{...b,owner:"other"}],[a,{...b,offsetMs:141}],
        [{...a,offsetMs:-1},b],[{...a,offsetMs:.25},b],[{...a,window:"PRIVATE"},b],[null,b]]
      .map(entries=>({transitionTiming:{entries,omitted:0}})),
    {transitionTiming:{entries:[a,b],omitted:1}},{transitionTiming:{entries:[a,b],omitted:0,pid:1}}];
  for (const patch of cases) {
    const f=await fixture(t,{provider:1,other:1},patch);
    await f.begin();f.advance(100);
    assert.deepEqual(await f.finish(),{state:"unknown",reason:"native_timing_unverified"});
    await assert.rejects(readFile(join(f.dir,"receipt.json")),{code:"ENOENT"});
  }
});

test("late provider transition outside the 96-entry detail cannot be hidden in the aggregate",async t=>{
  const entries=Array.from({length:96},(_,offsetMs)=>({offsetMs,owner:"unrelated"}));
  for(const omitted of [0,1,2]){
    const f=await fixture(t,{provider:1,other:96},{events:97,transitionTiming:{entries,omitted}});
    await f.begin();f.advance(200);
    const r=await f.finish();
    if(omitted===1){
      assert.ok(r.state==="completed");
      assert.equal(r.classification,"ambiguous");
      assert.equal(r.providerTransitions,1);
      assert.deepEqual(r.transitionTiming,{entries,omitted});
    } else assert.equal(r.state,"unknown");
  }
});

test("arbitrary request text maps to a stable, path-safe, case-sensitive observer identifier", () => {
  const request = "../nested/path/İstek \u0000";
  const key = observerRequestId(request);
  assert.match(key, /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(observerRequestId(request), key);
  assert.notEqual(observerRequestId(request.toLowerCase()), key);
  assert.notEqual(observerRequestId(key), key);
});

test("the 180 s witness must have started and time cannot be extended", async t => {
  const f = await fixture(t);
  const proof = await f.begin();
  assert.ok(proof.state === "observing");
  assert.equal(isObservationActive(proof, f.startedAt - 1), false);
  assert.equal(isObservationActive(proof, f.startedAt), true);
  assert.equal(isObservationActive(proof, f.startedAt + 179999), true);
  assert.equal(isObservationActive(proof, f.startedAt + 180000), false);
  assert.equal(isObservationActive({ ...proof, deadlineAt: proof.deadlineAt + 1 }, f.startedAt + 180000), false);
  assert.equal(isObservationActive(proof, Number.NaN), false);
  assert.equal(isObservationActive({ state: "unknown", reason: "missing" }, f.startedAt), false);
  f.advance(1);
  assert.equal(isObservationActive(await f.finish(), f.startedAt + 41), false);
});
