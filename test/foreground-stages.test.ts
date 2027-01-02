import {test} from "node:test";
import {strict as assert} from "node:assert";
import {preservesFocus, summarizeStages, summarizeTurnStages} from "../src/foreground-stages.js";
import type {BackgroundRecord} from "../src/background-observation.js";

const clock = {producerStart:1100,producerEnd:1300,planReserved:1500,reviewStart:1700,reviewEnd:1900};
const proof:Extract<BackgroundRecord,{state:"completed"}> = {
  state:"completed",classification:"other",runId:"run",startedAt:1000,terminalAt:1950,endedAt:2000,
  samples:66,events:6,elapsedMs:1000,providerTransitions:0,diagnosticTransitions:0,otherTransitions:6,
  ambiguousTransitions:0,nativeFinalSha256:"1".repeat(64),
  transitionTiming:{entries:[40,200,400,600,800,970].map(offsetMs=>({offsetMs,owner:"unrelated"})),omitted:0},
};
test("separate workflow intervals include preparation, reservation gap and closing",()=>{
  const s=summarizeStages(proof,clock);
  assert.equal(s.state,"recorded");
  assert.deepEqual(s.offsetsMs,[100,300,500,700,900]);
  assert.deepEqual(s.counts,{startup:{unrelated:1},producer:{unrelated:1},handoff:{unrelated:1},
    planThroughReviewReservation:{unrelated:1},review:{unrelated:1},closing:{unrelated:1}});
  assert.equal(preservesFocus(proof,"run"),true);
});
test("events within 32 ms of a boundary cannot be assigned to a participant",()=>{
  const entries=[467,468,500,532,533].map(offsetMs=>({offsetMs,owner:"provider" as const}));
  const changed={...proof,providerTransitions:5,otherTransitions:0,classification:"provider" as const,transitionTiming:{entries,omitted:0}};
  assert.deepEqual(summarizeStages(changed,clock).counts,
    {handoff:{provider:1},boundary:{provider:3},planThroughReviewReservation:{provider:1}});
  assert.equal(preservesFocus(changed,"run"),false);
});
test("inconsistent clocks or missing timing never manufacture a stage",()=>{
  for (const bad of [{producerStart:999},{producerEnd:1501},{planReserved:1701},{reviewStart:Infinity},{reviewEnd:1951}])
    assert.equal(summarizeStages(proof,{...clock,...bad}).state,"inconsistent");
  assert.equal(summarizeStages({...proof,transitionTiming:undefined},clock).state,"unavailable");
  assert.equal(summarizeStages({state:"unknown",reason:"cleanup"},clock).state,"unavailable");
});
test("the phase diagnostic cannot override scope, coverage, transition or identity checks",()=>{
  const late={...proof,otherTransitions:96,providerTransitions:1,classification:"ambiguous" as const,
    transitionTiming:{entries:Array.from({length:96},()=>({offsetMs:600,owner:"unrelated" as const})),omitted:1}};
  assert.equal(summarizeStages(late,clock).state,"truncated");
  assert.equal(preservesFocus(late,"run"),false);
  for(const patch of [{diagnosticTransitions:1},{samples:1},{providerTransitions:1},{ambiguousTransitions:1},
    {classification:"unchanged" as const}]) assert.equal(preservesFocus({...proof,...patch},"run"),false);
  assert.equal(preservesFocus(proof,"wrong"),false);
});

test("single-turn activity preserves both edges and the ambiguous time bands", () => {
  const timeline = { dispatchAt: 1100, settledAt: 1800 };
  const entries = [67, 68, 100, 132, 133, 767, 768, 800, 832, 833].map(offsetMs =>
    ({ offsetMs, owner: "unrelated" as const }));
  const observed = { ...proof, otherTransitions: 10, transitionTiming: { entries, omitted: 0 } };
  const result = summarizeTurnStages(observed, timeline);
  assert.equal(result.state, "recorded");
  assert.deepEqual(result.offsetsMs, [100, 800]);
  assert.deepEqual(result.counts, {
    startup: { unrelated: 1 },
    boundary: { unrelated: 6 },
    dispatchThroughSettlement: { unrelated: 2 },
    closing: { unrelated: 1 },
  });
  assert.equal(summarizeTurnStages({ ...observed, transitionTiming: { entries, omitted: 1 } }, timeline).state, "truncated");
});

test("single-turn diagnostics require coverage and ordered local timestamps", () => {
  const timeline = { dispatchAt: 1100, settledAt: 1800 };
  for (const patch of [{ dispatchAt: 999 }, { dispatchAt: NaN }, { settledAt: 1099 }, { settledAt: 1951 }]) {
    assert.equal(summarizeTurnStages(proof, { ...timeline, ...patch }).state, "inconsistent");
  }
  assert.equal(summarizeTurnStages({ state: "unknown", reason: "no_sample" }, timeline).state, "unavailable");
  assert.equal(summarizeTurnStages({ ...proof, transitionTiming: undefined }, timeline).state, "unavailable");
});
