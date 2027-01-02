import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const period = 180_000;
const bytesHash = (s: string) => createHash("sha256").update(s).digest("hex");
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code;
const execute = promisify(execFile);

export interface BackgroundIdentity {
  kind: "background";
  requestId: string;
  runId: string;
  bindingSha256: string;
}
interface Ready extends BackgroundIdentity { observerVersion: 2; timingVersion: 1; pid: number; startedAt: number; deadlineAt: number }
interface Armed { readySha256: string; armedAt: number }
interface Terminal { runId: string; nonce: string; observedAt: number; armedSha256: string }
type TransitionClass = "unchanged" | "other" | "provider" | "diagnostic" | "ambiguous";
export type ForegroundOwner = "provider" | "observer" | "ambient" | "unrelated" | "unclassified";
export interface TransitionTiming {
  entries: {offsetMs:number; owner:ForegroundOwner}[];
  omitted: number;
}
interface MeasuredTransitions {
  transitionTiming?: TransitionTiming;
  samples:number;
  events:number;
  providerTransitions:number;
  diagnosticTransitions:number;
  otherTransitions:number;
  ambiguousTransitions:number;
}
export type BackgroundRecord =
  | {state: "unknown"; reason: string; cleanupVerified?:false; nativeFinalSha256?:string; measured?:MeasuredTransitions}
  | {state: "observing"; runId: string; startedAt: number; deadlineAt: number}
  | {state: "completed"; classification: TransitionClass; runId: string; startedAt: number; terminalAt: number;
     endedAt: number; elapsedMs: number; transitionTiming?: TransitionTiming; samples: number; events: number; providerTransitions: number;
     diagnosticTransitions: number; otherTransitions: number; ambiguousTransitions: number; nativeFinalSha256: string};
// A request ID can be arbitrary text. Keep it out of paths and command lines.
// Use a namespaced, deterministic UUIDv8 on every attempt, including reattachment.
export function observerRequestId(requestId: string): string {
  const bytes = createHash("sha256").update("clawhandoff.foreground.v1\0")
    .update(JSON.stringify(requestId)).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const id = bytes.toString("hex");
  return [id.slice(0,8),id.slice(8,12),id.slice(12,16),id.slice(16,20),id.slice(20)].join("-");
}

export function isObservationActive(proof: BackgroundRecord, now = Date.now()):
  proof is Extract<BackgroundRecord, {state:"observing"}> {
  return proof.state === "observing" && integer(proof.startedAt) && integer(proof.deadlineAt) &&
    proof.deadlineAt - proof.startedAt === period && integer(now) &&
    proof.startedAt <= now && now < proof.deadlineAt;
}

interface Handle {pid: number; alive(): boolean}
type Launcher = (dir: string, id: BackgroundIdentity) => Promise<Handle>;
const unknown = (reason: string): BackgroundRecord => ({state:"unknown",reason});

async function launchWindows(dir: string, id: BackgroundIdentity): Promise<Handle> {
  const windows = process.env.SystemRoot;
  if (process.platform !== "win32" || !windows || !isAbsolute(windows)) throw new Error("Windows observer unavailable");
  const compiler = join(windows,"Microsoft.NET","Framework64","v4.0.30319","csc.exe");
  const exe = join(dir,"BackgroundForeground.exe");
  const source = fileURLToPath(new URL("../assets/BackgroundForeground.cs",import.meta.url));
  await execute(compiler,["/nologo","/noconfig","/reference:System.dll","/target:winexe","/reference:System.Windows.Forms.dll","/out:"+exe,source],
    {cwd:dir,windowsHide:true,timeout:20_000,maxBuffer:32_768});
  const child = spawn(exe,["180",id.requestId,id.runId,id.bindingSha256,String(process.pid)],{cwd:dir,stdio:"ignore",detached:true,windowsHide:true,shell:false});
  let failed = false;
  child.on("error",()=>{failed=true;});
  await new Promise<void>((resolve,reject)=>{child.once("spawn",resolve);child.once("error",reject);});
  child.unref();
  if (!child.pid) throw new Error("No observer pid");
  return {pid:child.pid,alive:()=>!failed && child.exitCode===null && child.signalCode===null};
}

async function read(dir: string, name: string): Promise<string|null> {
  const path = join(dir,name);
  let lst;
  try { lst=await lstat(path); } catch(e) { if(errorCode(e)==="ENOENT") return null; throw e; }
  if(!lst.isFile() || lst.size>16_384) throw new Error("Invalid observer file");
  const f = await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = await f.stat();
    if(!st.isFile() || st.dev!==lst.dev || st.ino!==lst.ino || st.size>16_384) throw new Error("Observer file replaced");
    const buf=Buffer.alloc(16_385);
    const {bytesRead}=await f.read(buf,0,buf.length,0);
    if(bytesRead!==st.size || bytesRead>16_384) throw new Error("Incomplete observer file");
    return buf.toString("utf8",0,bytesRead);
  } finally { await f.close(); }
}
async function publish(dir: string, name: string, bytes: string) {
  const temp=join(dir,name+"."+randomUUID()+".tmp");
  const f=await open(temp,"wx",0o600);
  try {
    try { await f.writeFile(bytes); await f.sync(); } finally { await f.close(); }
    try { await link(temp,join(dir,name)); } catch(e) { if(errorCode(e)!=="EEXIST") throw e; }
    const actual=await read(dir,name);
    if(actual===null) throw new Error("Missing observer file");
    return actual;
  } finally { await unlink(temp); }
}
async function directory(path: string) {
  if(!isAbsolute(path) || !(await lstat(path)).isDirectory() || relative(path,await realpath(path))!=="") {
    throw new Error("Expected original observer directory");
  }
}
async function claim(path: string) {
  try { await mkdir(path,{mode:0o700}); return true; }
  catch(e) { if(errorCode(e)!=="EEXIST") throw e; await directory(path); return false; }
}
const identityMatches = (actual: BackgroundIdentity, expected: BackgroundIdentity) =>
  actual.kind==="background" && actual.requestId===expected.requestId && actual.runId===expected.runId && actual.bindingSha256===expected.bindingSha256;
const validReady = (r: Ready,id: BackgroundIdentity) => identityMatches(r,id) && integer(r.pid) && r.pid>0 &&
  integer(r.startedAt) && r.startedAt>0 &&
  integer(r.deadlineAt) && r.deadlineAt===r.startedAt+period;
const stopText = (t: Terminal) => [t.runId,t.nonce,t.observedAt,""].join("\n");
interface ArmedEvidence {ready: Ready; armed: Armed; armedSha256: string}
async function evidence(dir: string, id: BackgroundIdentity):Promise<ArmedEvidence|null> {
  const armedBytes=await read(dir,"armed.json");
  if(armedBytes===null) return null;
  const readyBytes=await read(dir,"ready.json");
  if(!readyBytes) throw new Error("Missing original readiness");
  const ready:Ready=JSON.parse(readyBytes), armed:Armed=JSON.parse(armedBytes);
  if(!validReady(ready,id) || ready.observerVersion!==2 || ready.timingVersion!==1 || armed.readySha256!==bytesHash(readyBytes) || !integer(armed.armedAt) ||
    armed.armedAt<ready.startedAt || armed.armedAt>=ready.deadlineAt) throw new Error("Invalid original readiness");
  return {ready,armed,armedSha256:bytesHash(armedBytes)};
}
function validTerminal(t: Terminal, e: ArmedEvidence) {
  return t.runId===e.ready.runId && uuid.test(t.nonce) && t.armedSha256===e.armedSha256 &&
    integer(t.observedAt) && t.observedAt>=e.armed.armedAt && t.observedAt<e.ready.deadlineAt;
}
// Fresh dispatch requires a bound V2 parent and disjoint coverage counters.
function validCoverage(d:Record<string,number>,samples:number,events:number):boolean {
  const {nullPolls:p, bridgedNullPolls:b, bridgedSpans:n, maxBridgedMs:ms,
    nullEvents:e, initialUnavailable:i, desktopUnavailable:u, callbackErrors:c, observerErrors:o}=d;
  if(!integer(p)||!integer(b)||!integer(n)||!integer(ms)||!integer(e)||!integer(i)||
     !integer(u)||!integer(c)||!integer(o)||!integer(d.unrelatedTransitions)) return false;
  const missing=p-b+e+i+u+c+o;
  return Number.isSafeInteger(samples+events) && p<=samples && e<=events && i<=1 &&
    u<=samples-p+events-e && b<=p && n<=b && n<=d.unrelatedTransitions && n<=events-e &&
    b<=samples-n && (n===0 ? b===0 && ms===0 : ms<=32) &&
    Number.isSafeInteger(missing) && missing===d.unavailableSamples;
}
// A V2 observer with timingVersion 1 binds the extension at readiness, before dispatch.
// Exclude all unexpected fields (e.g. process names); never infer an event from a poll gap.
function validTiming(t:TransitionTiming, d:Record<string,number>, elapsed:number, samples:number, events:number) {
  if (!t || !Array.isArray(t.entries) || Object.keys(t).length!==2 || !integer(t.omitted)) return false;
  const left = new Map<ForegroundOwner,number>([
    ["provider",d.providerTransitions!], ["observer",d.observerTransitions!], ["ambient",d.ambientTransitions!],
    ["unrelated",d.unrelatedTransitions!], ["unclassified",d.unclassifiedTransitions!],
  ]);
  const count = [...left.values()].reduce((sum,x)=>sum+x,0);
  if (!Number.isSafeInteger(count) || count>samples+events || t.entries.length!==Math.min(96,count) ||
      t.omitted!==count-t.entries.length) return false;
  let last=0;
  for (const entry of t.entries) {
    if (!entry || Object.keys(entry).length!==2 || !integer(entry.offsetMs) ||
        entry.offsetMs<last || entry.offsetMs>elapsed) return false;
    const n=left.get(entry.owner);
    if (!n) return false;
    left.set(entry.owner,n-1);
    last=entry.offsetMs;
  }
  return true;
}
function finished(e: ArmedEvidence,t: Terminal,raw: string,now: number):BackgroundRecord {
  const f=JSON.parse(raw), r=e.ready;
  if(!integer(now) || !validReady(f,r) || f.observerVersion!==r.observerVersion || f.pid!==r.pid || f.startedAt!==r.startedAt || f.deadlineAt!==r.deadlineAt ||
    f.outcome!=="stopped" || typeof f.cleanupVerified!=="boolean" || f.nonce!==t.nonce || f.terminalAt!==t.observedAt ||
    !integer(f.endedAt) || f.endedAt<t.observedAt || f.endedAt>=r.deadlineAt || f.endedAt>now ||
    !integer(f.elapsedMs) || f.elapsedMs<=0 || f.elapsedMs>=period || f.elapsedMs<t.observedAt-e.armed.armedAt ||
    Math.abs(f.endedAt-r.startedAt-f.elapsedMs)>32 || !integer(f.samples) || f.samples<2 || !integer(f.events)) {
    return unknown("native_coverage_unverified");
  }
  const {providerTransitions,diagnosticTransitions,otherTransitions,ambiguousTransitions}=f;
  const detail=f.passive;
  if(![providerTransitions,diagnosticTransitions,otherTransitions,ambiguousTransitions].every(integer) || detail?.version!==r.observerVersion ||
    !validCoverage(detail,f.samples,f.events) ||
    detail.providerTransitions!==providerTransitions || detail.observerTransitions!==diagnosticTransitions || detail.unrelatedTransitions!==otherTransitions ||
    ![detail.ambientTransitions,detail.unclassifiedTransitions,detail.desktopSwitches,detail.unavailableSamples,detail.coverageGaps].every(integer) ||
    detail.ambientTransitions+detail.unclassifiedTransitions+detail.desktopSwitches+detail.unavailableSamples+detail.coverageGaps!==ambiguousTransitions ||
    f.foreground!==(!f.cleanupVerified || ambiguousTransitions ? "unknown" : providerTransitions+diagnosticTransitions+otherTransitions ? "changed" : "stable"))
    return unknown("native_counters_unverified");
  if(f.timingVersion!==r.timingVersion || !validTiming(f.transitionTiming,detail,f.elapsedMs,f.samples,f.events))
    return unknown("native_timing_unverified");
  const timing = {transitionTiming:f.transitionTiming as TransitionTiming};
  if(!f.cleanupVerified) return {state:"unknown",reason:"native_cleanup_unverified",cleanupVerified:false,
    nativeFinalSha256:bytesHash(raw),measured:{samples:f.samples,events:f.events,providerTransitions,diagnosticTransitions,otherTransitions,ambiguousTransitions,...timing}};
  const types=[providerTransitions,diagnosticTransitions,otherTransitions].filter(n=>n>0).length;
  const classification:TransitionClass=ambiguousTransitions>0 || types>1 ? "ambiguous" : providerTransitions ? "provider" :
    diagnosticTransitions ? "diagnostic" : otherTransitions ? "other" : "unchanged";
  return {state:"completed",classification,runId:r.runId,startedAt:r.startedAt,terminalAt:t.observedAt,endedAt:f.endedAt,
    elapsedMs:f.elapsedMs,samples:f.samples,events:f.events,providerTransitions,diagnosticTransitions,otherTransitions,ambiguousTransitions,
    nativeFinalSha256:bytesHash(raw),...timing};
}

async function outcome(dir:string,e:ArmedEvidence,t:Terminal,raw:string,now:number):Promise<BackgroundRecord> {
  const result=finished(e,t,raw,now);
  if(result.state!=="completed" && !(result.state==="unknown" && result.nativeFinalSha256)) return result;
  const bytes=JSON.stringify(result);
  return await publish(dir,"receipt.json",bytes)===bytes ? result : unknown("observer_receipt_changed");
}

export class BackgroundObservation {
  constructor(private readonly launch: Launcher=launchWindows,private readonly now=Date.now,
    private readonly sleep:(ms:number)=>Promise<void>=delay,private readonly monotonic=()=>performance.now()) {}
  private async existing(dir: string,requestId: string,binding: string,wait: boolean):Promise<BackgroundRecord> {
    const until=this.monotonic()+(wait?26_000:0);
    do {
      if(await read(dir,"start-failure.json")!==null) return unknown("observer_unavailable_before_dispatch");
      const raw=await read(dir,"owner.json");
      if(raw) {
        const id:BackgroundIdentity=JSON.parse(raw);
        if(id.kind!=="background" || !uuid.test(id.runId) || id.requestId!==requestId || id.bindingSha256!==binding) return unknown("observer_binding_mismatch");
        const e=await evidence(dir,id);
        if(e){
          const terminalRaw=await read(dir,"terminal.json");
          const finalRaw=await read(dir,"final.json");
          if(terminalRaw && finalRaw){
            const t:Terminal=JSON.parse(terminalRaw);
            if(!validTerminal(t,e) || (await read(dir,"stop.txt"))!==stopText(t)) return unknown("observer_terminal_unverified");
            return await outcome(dir,e,t,finalRaw,this.now());
          }
          const stop=await read(dir,"stop.txt");
          if(terminalRaw){
            // Recover a coordinator crash after committing terminal.json but before writing stop.txt.
            const t:Terminal=JSON.parse(terminalRaw);
            if(!validTerminal(t,e) || (stop!==null && stop!==stopText(t))) return unknown("observer_terminal_unverified");
            // Once terminal.json exists the witness cannot authorize a new dispatch.
            return await this.finish(dirname(dirname(dir)), requestId, binding);
          }
          if(stop!==null || finalRaw!==null) return unknown("observer_ended_before_terminal");
          const now=this.now();
          if(!integer(now) || now<e.armed.armedAt || now>=e.ready.deadlineAt) return unknown("observer_window_expired");
          return {state:"observing",runId:id.runId,startedAt:e.ready.startedAt,deadlineAt:e.ready.deadlineAt};
        }
      }
      if(this.monotonic()>=until) break;
      await this.sleep(40);
    } while(true);
    // If a contender proceeds while startup is still pending, permanently disqualify coverage.
    // A delayed ready file cannot retroactively cover that dispatch.
    await publish(dir,"start-failure.json",JSON.stringify({reason:"missing_predispatch_readiness"}));
    return unknown("missing_predispatch_readiness");
  }
  async begin(root:string,requestId:string,binding:string,alreadyStarted:boolean):Promise<BackgroundRecord> {
    if(!uuid.test(requestId) || !hash.test(binding)) return unknown("invalid_observer_identity");
    const parent=join(root,"background-observation"),dir=join(parent,requestId);
    try {
      await directory(root); await claim(parent);
      if(!await claim(dir)) return await this.existing(dir,requestId,binding,!alreadyStarted);
      if(alreadyStarted) {
        await publish(dir,"start-failure.json",JSON.stringify({reason:"not_armed_before_dispatch"}));
        return unknown("missing_predispatch_readiness");
      }
      const id:BackgroundIdentity={kind:"background",requestId,runId:randomUUID(),bindingSha256:binding};
      const owner=JSON.stringify(id);
      if(await publish(dir,"owner.json",owner)!==owner) return unknown("observer_binding_mismatch");
      try {
        const child=await this.launch(dir,id);
        const until=this.monotonic()+5_000;
        do {
          if(!child.alive()) break;
          const raw=await read(dir,"ready.json");
          if(raw){
            const r:Ready=JSON.parse(raw), at=this.now();
            if(!validReady(r,id) || r.observerVersion!==2 || r.timingVersion!==1 || r.pid!==child.pid || !integer(at) || at<r.startedAt || at>=r.deadlineAt ||
              (await read(dir,"terminal.json"))!==null || (await read(dir,"stop.txt"))!==null || (await read(dir,"final.json"))!==null) break;
            const armed=JSON.stringify({readySha256:bytesHash(raw),armedAt:at});
            if(await publish(dir,"armed.json",armed)!==armed) break;
            return await this.existing(dir,requestId,binding,false);
          }
          await this.sleep(40);
        } while(this.monotonic()<until);
      } catch { /* Keep the original claim, including after a launch problem. */ }
      await publish(dir,"start-failure.json",JSON.stringify({runId:id.runId,reason:"observer_unavailable_before_dispatch"}));
      return unknown("observer_unavailable_before_dispatch");
    } catch { return unknown("observer_storage_unverified"); }
  }
  async finish(root:string,requestId:string,binding:string):Promise<BackgroundRecord> {
    if(!uuid.test(requestId) || !hash.test(binding)) return unknown("invalid_observer_identity");
    const dir=join(root,"background-observation",requestId);
    try {
      await directory(root); await directory(dirname(dir)); await directory(dir);
      const raw=await read(dir,"owner.json");
      if(!raw || (await read(dir,"start-failure.json"))!==null) return unknown("missing_predispatch_readiness");
      const id:BackgroundIdentity=JSON.parse(raw);
      if(id.requestId!==requestId || id.bindingSha256!==binding || !uuid.test(id.runId) || id.kind!=="background") return unknown("observer_binding_mismatch");
      const e=await evidence(dir,id);
      if(!e) return unknown("missing_predispatch_readiness");
      let term=await read(dir,"terminal.json");
      if(!term) {
        const stale=(await read(dir,"stop.txt"))!==null || (await read(dir,"final.json"))!==null;
        term=await read(dir,"terminal.json");
        if(!term){
          const at=this.now();
          if(stale || !integer(at) || at<e.armed.armedAt || at>=e.ready.deadlineAt) return unknown("observer_ended_before_terminal");
          term=await publish(dir,"terminal.json",JSON.stringify({runId:id.runId,nonce:randomUUID(),observedAt:at,armedSha256:e.armedSha256}));
        }
      }
      const t:Terminal=JSON.parse(term);
      if(!validTerminal(t,e)) return unknown("observer_terminal_unverified");
      const stop=stopText(t);
      if(await publish(dir,"stop.txt",stop)!==stop) return unknown("observer_terminal_unverified");
      const until=this.monotonic()+4_000;
      do {
        const rawFinal=await read(dir,"final.json");
        if(rawFinal) return await outcome(dir,e,t,rawFinal,this.now());
        const left=e.ready.deadlineAt-this.now();
        if(left<=0 || this.monotonic()>=until) break;
        await this.sleep(Math.min(40,left));
      } while(true);
      return unknown("native_terminal_unavailable");
    } catch { return unknown("observer_storage_unverified"); }
  }
}
export const backgroundObservation=new BackgroundObservation();
export default backgroundObservation;
