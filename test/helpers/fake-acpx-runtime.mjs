import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Faithful test double for `openclaw/acpx`'s `acpx/runtime` public API (`>=0.23.0`).
 * Simulates shared queue-owner persistence and the `watchSession` journal across
 * `SharedAcpRuntime.shutdown()` / `BridgeService` restarts.
 */

const BUILTIN_AGENTS = ["claude", "codex", "gemini", "antigravity", "pi", "cursor", "copilot", "openclaw"];

const states = new Map();

function stateKey() {
  return process.env.FAKE_ACPX_STATE_FILE || "__default__";
}

function loadScriptFromFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return { queuedTurns: [] };
  }
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function getStore() {
  const key = stateKey();
  let store = states.get(key);
  if (!store) {
    const script = loadScriptFromFile(process.env.FAKE_ACPX_STATE_FILE);
    store = {
      script,
      turnCursor: 0,
      sessions: new Map(), // `${agent}\0${sessionKey}` -> { handle, cwd, journal: [], listeners: Set<fn> }
      activeTimers: new Map(), // requestId -> { cancel: fn }
      stats: {
        ensureSessionCalls: 0,
        findSessionCalls: 0,
        startTurnCalls: 0,
        watchSessionCalls: 0,
        cancelCalls: 0,
        shutdownCalls: 0,
        setModeCalls: [],
        setModelCalls: [],
        registryOverrides: [],
        seenCwds: [],
      },
    };
    states.set(key, store);
  }
  return store;
}

function flushStats(store) {
  const statsPath = process.env.FAKE_ACPX_STATS_FILE;
  if (statsPath) {
    writeFileSync(statsPath, JSON.stringify(store.stats, null, 2), "utf8");
  }
}

function appendJournal(session, event) {
  const indexed = { ...event, cursor: `cur_${session.journal.length}` };
  session.journal.push(indexed);
  for (const listener of [...session.listeners]) {
    listener(indexed);
  }
}

export function createAgentRegistry(params) {
  const overrides = params?.overrides ?? {};
  const store = getStore();
  if (Object.keys(overrides).length > 0) {
    store.stats.registryOverrides.push(overrides);
    flushStats(store);
  }
  return {
    resolve(agentName) {
      if (overrides[agentName]) return overrides[agentName];
      if (BUILTIN_AGENTS.includes(agentName)) return [agentName, "--acp"];
      return "";
    },
    list() {
      return [...new Set([...BUILTIN_AGENTS, ...Object.keys(overrides)])];
    },
  };
}

export function createSharedAcpRuntime(options) {
  const store = getStore();
  let closed = false;
  const abortController = new AbortController();

  const assertOpen = () => {
    if (closed) {
      throw new Error("Shared ACP runtime is shut down.");
    }
  };

  return {
    async findSession(input) {
      assertOpen();
      store.stats.findSessionCalls += 1;
      flushStats(store);
      const session = store.sessions.get(`${input.agent}\0${input.sessionKey}`);
      return session ? { ...session.handle } : undefined;
    },

    async ensureSession(input) {
      assertOpen();
      if (input.mode !== "persistent") {
        throw new Error("Shared sessions require persistent mode.");
      }
      store.stats.ensureSessionCalls += 1;
      if (input.cwd) {
        store.stats.seenCwds.push(input.cwd);
      }
      flushStats(store);

      const mapKey = `${input.agent}\0${input.sessionKey}`;
      let session = store.sessions.get(mapKey);
      if (!session) {
        const recordId = `acpxrec_${store.sessions.size + 1}`;
        session = {
          cwd: input.cwd ?? options.cwd,
          handle: {
            backend: "acpx-shared",
            sessionKey: input.sessionKey,
            runtimeSessionName: recordId,
            acpxRecordId: recordId,
            backendSessionId: `acp_${recordId}`,
            cwd: input.cwd ?? options.cwd,
          },
          journal: [],
          listeners: new Set(),
        };
        store.sessions.set(mapKey, session);
      }
      return { ...session.handle };
    },

    startTurn(input) {
      assertOpen();
      if (input.mode !== "prompt") {
        throw new Error("Shared turns support prompt mode only.");
      }
      store.stats.startTurnCalls += 1;
      flushStats(store);

      const session = [...store.sessions.values()].find(
        (entry) => entry.handle.acpxRecordId === input.handle.acpxRecordId,
      );
      if (!session) {
        throw new Error("Unknown shared session handle.");
      }

      const spec = store.script.queuedTurns?.[store.turnCursor] ?? {
        replyText: '```handoff-result\n{"disposition":"completed","summaryDelta":"default ok","blockers":[],"claimedChecks":[]}\n```',
      };
      store.turnCursor += 1;

      const eventQueue = [];
      let queueWake = null;
      let eventsDone = false;
      const pushEvent = (evt) => {
        eventQueue.push(evt);
        if (queueWake) {
          const wake = queueWake;
          queueWake = null;
          wake();
        }
      };
      const endEvents = () => {
        eventsDone = true;
        if (queueWake) {
          const wake = queueWake;
          queueWake = null;
          wake();
        }
      };

      let resolveResult;
      const result = new Promise((res) => {
        resolveResult = res;
      });

      appendJournal(session, { type: "turn_started", requestId: input.requestId });

      let settled = false;
      const finish = (turnResult) => {
        if (settled) return;
        settled = true;
        store.activeTimers.delete(input.requestId);
        appendJournal(session, { type: "turn_result", requestId: input.requestId, result: turnResult });
        endEvents();
        resolveResult(turnResult);
      };

      const execute = () => {
        if (settled) return;
        let replyText = spec.replyText ?? "";
        if (spec.writeWorktreeCommit && session.cwd) {
          const { file, content, message, branch, pushToOrigin } = spec.writeWorktreeCommit;
          if (branch) {
            execFileSync("git", ["checkout", "-B", branch], { cwd: session.cwd });
          }
          writeFileSync(join(session.cwd, file), content, "utf8");
          execFileSync("git", ["add", file], { cwd: session.cwd });
          execFileSync("git", ["commit", "-m", message], { cwd: session.cwd });
          const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: session.cwd, encoding: "utf8" }).trim();
          if (pushToOrigin && branch) {
            execFileSync("git", ["push", "-u", "origin", branch], { cwd: session.cwd });
          }
          replyText = replyText.replaceAll("__HEAD_SHA__", sha);
        }

        if (spec.thoughtText) {
          pushEvent({ type: "text_delta", text: spec.thoughtText, stream: "thought" });
          appendJournal(session, {
            type: "message",
            requestId: input.requestId,
            message: {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                update: {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: spec.thoughtText },
                },
              },
            },
          });
        }

        if (replyText) {
          const mid = Math.max(1, Math.floor(replyText.length / 2));
          const parts = [replyText.slice(0, mid), replyText.slice(mid)].filter(Boolean);
          for (const part of parts) {
            pushEvent({ type: "text_delta", text: part, stream: "output" });
            appendJournal(session, {
              type: "message",
              requestId: input.requestId,
              message: {
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: part },
                  },
                },
              },
            });
          }
        }

        if (spec.status === "failed") {
          finish({ status: "failed", error: { message: spec.errorMessage ?? "simulated failure" } });
        } else if (spec.status === "cancelled") {
          finish({ status: "cancelled", stopReason: "cancelled" });
        } else {
          finish({ status: "completed", stopReason: "end_turn" });
        }
      };

      const delayMs = spec.delayMs ?? 15;
      const timer = setTimeout(execute, delayMs);
      store.activeTimers.set(input.requestId, {
        cancel: () => {
          clearTimeout(timer);
          finish({ status: "cancelled", stopReason: "cancelled" });
        },
      });

      return {
        requestId: input.requestId,
        promptStarted: Promise.resolve(),
        events: {
          async *[Symbol.asyncIterator]() {
            while (!eventsDone || eventQueue.length > 0) {
              if (eventQueue.length > 0) {
                yield eventQueue.shift();
              } else {
                await new Promise((res) => {
                  queueWake = res;
                });
              }
            }
          },
        },
        result,
        async cancel() {
          store.stats.cancelCalls += 1;
          flushStats(store);
          const active = store.activeTimers.get(input.requestId);
          if (active) active.cancel();
        },
      };
    },

    watchSession(input) {
      assertOpen();
      store.stats.watchSessionCalls += 1;
      flushStats(store);
      const session = [...store.sessions.values()].find(
        (entry) => entry.handle.acpxRecordId === input.handle.acpxRecordId,
      );
      if (!session) {
        throw new Error("Shared session record is unavailable.");
      }

      const combinedSignal = input.signal
        ? AbortSignal.any([input.signal, abortController.signal])
        : abortController.signal;

      return {
        async *[Symbol.asyncIterator]() {
          let index = 0;
          while (!combinedSignal.aborted) {
            if (index < session.journal.length) {
              yield session.journal[index++];
              continue;
            }
            await new Promise((res) => {
              const onEvent = () => {
                cleanup();
                res();
              };
              const onAbort = () => {
                cleanup();
                res();
              };
              const cleanup = () => {
                session.listeners.delete(onEvent);
                combinedSignal.removeEventListener("abort", onAbort);
              };
              session.listeners.add(onEvent);
              combinedSignal.addEventListener("abort", onAbort, { once: true });
            });
          }
        },
      };
    },

    async setMode(input) {
      assertOpen();
      if (store.script.failSetMode) {
        throw new Error(String(store.script.failSetMode));
      }
      store.stats.setModeCalls.push({ sessionKey: input.handle.sessionKey, mode: input.mode });
      flushStats(store);
    },

    async setModel(input) {
      assertOpen();
      if (store.script.failSetModel) {
        throw new Error(String(store.script.failSetModel));
      }
      store.stats.setModelCalls.push({ sessionKey: input.handle.sessionKey, model: input.model });
      flushStats(store);
    },

    async cancel(input) {
      assertOpen();
      store.stats.cancelCalls += 1;
      flushStats(store);
      const session = [...store.sessions.values()].find(
        (entry) => entry.handle.acpxRecordId === input.handle.acpxRecordId,
      );
      if (!session) return;
      for (const [, active] of [...store.activeTimers.entries()]) {
        active.cancel();
      }
    },

    async close() {
      assertOpen();
    },

    async shutdown() {
      closed = true;
      store.stats.shutdownCalls += 1;
      flushStats(store);
      // Matches real SharedAcpRuntime.shutdown(): detaches this client; queued work keeps running!
      abortController.abort();
    },
  };
}
