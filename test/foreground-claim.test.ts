import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { BridgeStore } from "../src/store.js";
import type { HandoffEnvelopeV2 } from "../src/types.js";

test("a late or cross-handoff claim never releases a desktop dispatch or stores false coverage", t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const store = new BridgeStore(":memory:");
  t.after(() => store.close());
  const handoffId = randomUUID(), turnId = randomUUID();
  const now = new Date().toISOString();
  store.createInitialIntent({
    session: {
      handoffId, requestId: randomUUID(), workspaceId: "fixture", targetId: "app",
      title: "offline dispatch", mode: "investigate", publisherOwner: "none",
      repoId: "fixture", pinnedBaseCommitSha: "a".repeat(40), lockedPaths: [],
      envelope: {} as HandoffEnvelopeV2, remoteSessionKey: "desktop:claude:fixture",
      lifecycleStatus: "running", maxAutonomousTurns: null, sameBlockerStreak: 0,
      createdAt: now, updatedAt: now,
    },
    turn: { turnId, idempotencyKey: randomUUID(), promptText: "fixture", now },
  });
  const proof = {
    binding: "f".repeat(64),
    ready: { state: "observing" as const, runId: randomUUID(), startedAt: start, deadlineAt: start + 180_000 },
  };
  assert.equal(store.claimDispatch(randomUUID(), turnId, proof), false);
  assert.equal(store.claimDispatch(handoffId, turnId, proof), true);
  assert.equal(store.claimDispatch(handoffId, turnId, proof), false);
  store.finishForeground(turnId, proof.binding, { state: "unknown", reason: "too_early" });
  assert.equal(store.readForeground(turnId)?.result, undefined);
  assert.equal(store.releaseUnsentClaim(handoffId, turnId), true);
  assert.equal(store.readForeground(turnId), undefined);
  t.mock.timers.tick(180_000);
  assert.throws(() => store.claimDispatch(handoffId, turnId, proof), /outside its dispatch window/);
  assert.equal(store.getLatestTurn(handoffId)?.dispatchState, "prepared");
  assert.equal(store.readForeground(turnId), undefined);
});
