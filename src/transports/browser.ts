import { setTimeout as delay } from "node:timers/promises";
import {
  browserRecoveryLimits,
  browserRestoreStep,
  decideBrowserRecovery,
  noteHealthy,
  noteReload,
  noteUnhealthy,
  type BrowserCondition,
  type BrowserPageHealth,
  type BrowserRecoveryLimits,
  type BrowserRecoveryState,
  type BrowserRecoveryStep,
} from "../browser-health.js";
import { inspectBrowserTurn, wrapBrowserNudge, wrapBrowserPrompt } from "../browser-turn.js";
import {
  BrowserNotReady,
  BrowserUnattachedBeforeTyping,
  ChromeChat,
  isBrowserConnectFailure,
  type ChromeFailure,
  type SendOutcome,
} from "../chrome-chat.js";
import { parseBrowserSessionRoute, sameBrowserSessionUrl } from "../config.js";
import {
  BridgeError,
  type BrowserTargetConfig,
  type HandoffResultEnvelopeV2,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import type { DirectiveOverride, TransportAdapter, TransportHostContext } from "./types.js";

/** Why a browser turn returns without a reply, as far as the bridge knows. */
interface BrowserWaiting {
  condition: BrowserCondition;
  health: BrowserPageHealth;
  reloads: number;
}

interface BrowserPublicationCheck {
  at: number;
  note: string;
  /** GitHub shows the pull request at a head with the verified tree. */
  landed?: { url: string; headSha: string };
  /** The head moved to a commit without the verified tree. */
  foreign?: string;
}

export class BrowserTransportAdapter implements TransportAdapter<BrowserTargetConfig> {
  readonly transport = "browser" as const;
  readonly supportsLocalWorktree = false;

  private readonly browserChats = new Map<string, ChromeChat>();
  /** Last visible change per browser turn, for stall detection. */
  private readonly browserProgress = new Map<string, { progress: string; since: number }>();
  /** Nudges this process sent per browser turn, in case the chat does not show them as expected. */
  private readonly browserNudgesSent = new Map<string, number>();
  /** Turns whose nudge this process typed but could not send yet. */
  private readonly browserNudgeTyped = new Set<string>();
  /** Per browser turn: the current episode of a chat that is not ready. */
  private readonly browserRecovery = new Map<string, BrowserRecoveryState>();
  /** When a claimed request was first seen neither in the composer nor in the transcript. */
  private readonly browserUnsentSince = new Map<string, number>();
  /** The latest GitHub check of a browser turn that publishes an update. */
  private readonly browserPublicationChecks = new Map<string, BrowserPublicationCheck>();
  private readonly browserLimits: BrowserRecoveryLimits = browserRecoveryLimits();

  private browser(target: BrowserTargetConfig): ChromeChat {
    const identity = parseBrowserSessionRoute(target.sessionUrl, target.basePath)?.identity ?? target.sessionUrl;
    const key = JSON.stringify([identity, target.browserMcp.command, target.browserMcp.args]);
    let chat = this.browserChats.get(key);
    if (!chat) {
      chat = new ChromeChat({
        ...target.browserMcp,
        sessionUrl: target.sessionUrl,
        basePath: target.basePath,
        navigationTimeoutMs: this.browserLimits.navigationTimeoutMs,
      });
      this.browserChats.set(key, chat);
    }
    return chat;
  }

  buildRemoteSessionKey(target: BrowserTargetConfig): string {
    return `browser:${target.sessionUrl}`;
  }

  initialRemoteSessionUrl(target: BrowserTargetConfig): string {
    return target.sessionUrl;
  }

  matchesSession(session: SessionRecord, target: BrowserTargetConfig): boolean {
    const key = session.remoteSessionKey;
    return Boolean(
      key &&
        key.startsWith("browser:") &&
        sameBrowserSessionUrl(key.slice("browser:".length), target.sessionUrl, target.basePath),
    );
  }

  async preflight(
    target: BrowserTargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    await this.browser(target).read();
    return {
      targetId: params.targetId,
      transport: "browser",
      gatewayHealthy: false,
      browserReady: true,
      targetHealthy: true,
      authReady: true,
      agentFound: true,
      availableAgentIds: [target.agentId],
      rivalPullRequests: await ctx.githubReconciler.findRivalPullRequests(params),
    };
  }

  async attachTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: BrowserTargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const { handoffId } = session;
    const { turnId, idempotencyKey } = turn;
    const chat = this.browser(target);
    const limits = this.browserLimits;
    const deadline = Date.now() + waitBudgetMs;
    let submitted = turn.dispatchState !== "prepared";
    let accepted = turn.dispatchState === "dispatched" || Boolean(turn.runId);
    let needsDispatchRecord = turn.dispatchState !== "dispatched";
    let reply: string | undefined;
    let markedUncertain = false;
    let waiting: BrowserWaiting | undefined;
    let unattached: ChromeFailure | undefined;
    const recovery = {
      idleStallMs: target.recovery?.idleStallMs ?? 180_000,
      busyStallMs: target.recovery?.busyStallMs ?? 1_200_000,
      maxNudges: target.recovery?.maxNudges ?? 2,
    };
    const requestText = wrapBrowserPrompt(idempotencyKey, turn.promptText);
    const uncertain = (errorText: string) => {
      markedUncertain = true;
      ctx.store.markTurnUncertain({ handoffId, turnId, errorText, now: new Date().toISOString() });
    };
    const pause = async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await delay(Math.min(remaining, limits.pollMs));
      return true;
    };
    const claimRequest = () => {
      const claimed = ctx.store.claimDispatch(handoffId, turnId);
      submitted = true;
      return claimed;
    };

    try {
      let transientIdlePolls = 0;
      for (;;) {
        const view = await chat.observe(idempotencyKey);
        if (view.health !== "ready") {
          const step = this.browserRecoveryStep(turnId, view.health);
          if (step.kind === "give_up") {
            const state = this.browserRecovery.get(turnId)!;
            waiting = { condition: step.condition, health: view.health, reloads: state.reloads };
            break;
          }
          if (step.kind === "reload") {
            const outcome = await chat.reload();
            const state = noteReload(this.browserRecovery.get(turnId)!, outcome, Date.now());
            this.browserRecovery.set(turnId, state);
            waiting = {
              condition: view.health === "loading" ? "chat_loading" : "chat_disconnected",
              health: view.health,
              reloads: state.reloads,
            };
            if (outcome === "offline") continue;
            if (!(await pause())) break;
            continue;
          }
          waiting = {
            condition: step.condition,
            health: view.health,
            reloads: this.browserRecovery.get(turnId)!.reloads,
          };
          if (!(await pause())) break;
          continue;
        }
        if (this.browserRecovery.get(turnId)?.unhealthySince !== undefined) {
          this.browserProgress.delete(turnId);
        }
        this.browserRecovery.set(turnId, noteHealthy());
        waiting = undefined;

        if (!submitted) {
          const outcome = await this.browserSend(() => chat.send(requestText, claimRequest));
          if (outcome === "typed") waiting = { condition: "request_typed_unsent", health: "ready", reloads: 0 };
          if (outcome !== "sent" && !(await pause())) break;
          continue;
        }

        const receipt = inspectBrowserTurn(view.transcript!, idempotencyKey, accepted);
        if (
          needsDispatchRecord &&
          (receipt.state === "running" || receipt.state === "completed" || receipt.state === "failed")
        ) {
          ctx.store.recordDispatched({
            handoffId,
            turnId,
            remoteSessionKey: `browser:${target.sessionUrl}`,
            remoteSessionUrl: target.sessionUrl,
            runId: `browser:${idempotencyKey}`,
            now: new Date().toISOString(),
          });
          accepted = true;
          needsDispatchRecord = false;
          this.browserUnsentSince.delete(turnId);
        }
        if (receipt.state === "completed") {
          this.forgetBrowserTurn(turnId);
          reply = receipt.text;
          break;
        }

        if (receipt.state === "absent") {
          if (view.draft === "request") {
            waiting = { condition: "request_typed_unsent", health: "ready", reloads: 0 };
            if (!view.busy) {
              if (ctx.store.browserResendClaimed(turnId)) {
                uncertain(
                  "The bridge already pressed send once for this request, yet it is still in the composer and not in the transcript. Open the chat, press send yourself if the request is still unsent, then attach again.",
                );
                break;
              }
              const outcome = await this.browserSend(() =>
                chat.submitTyped(requestText, () => ctx.store.claimBrowserResend(handoffId, turnId)),
              );
              if (outcome === "sent") continue;
              if (outcome === "unclaimed") {
                uncertain(
                  "The request is still in the composer, and the bridge may not send it again. Open the chat, press send yourself if it is still unsent, then attach again.",
                );
                break;
              }
            }
            if (!(await pause())) break;
            continue;
          }
          const since = this.browserUnsentSince.get(turnId) ?? Date.now();
          this.browserUnsentSince.set(turnId, since);
          if (Date.now() - since >= limits.unsentConfirmMs) {
            uncertain(
              "The request was claimed for sending, but the chat shows it neither in the composer nor in the transcript. Open the chat: if it is not there or queued, abort this handoff locally and start again.",
            );
            break;
          }
          if (!(await pause())) break;
          continue;
        }
        this.browserUnsentSince.delete(turnId);

        const quietMs = this.quietBrowserTurnMs(turnId, receipt.progress);
        const idleStalled = receipt.state === "running" && receipt.idleWithoutAnswer && quietMs >= recovery.idleStallMs;
        if (accepted && (receipt.state === "failed" || idleStalled)) {
          const nudges = Math.max(receipt.nudges ?? 0, this.browserNudgesSent.get(turnId) ?? 0);
          const publication = await this.browserPublication(session, turn, true, ctx);
          if (publication?.foreign) {
            uncertain(
              `${publication.foreign} The bridge does not nudge Robo while the pull request has a head it did not authorize. Inspect the pull request and the chat, then attach again.`,
            );
            break;
          }
          if (nudges >= recovery.maxNudges) {
            const landed = publication?.landed
              ? `The publication landed (${publication.landed.url} is at ${publication.landed.headSha} with the verified tree); only Robo's final reply, such as the pull request description edit, is missing. `
              : "";
            uncertain(
              landed +
                (receipt.state === "failed"
                  ? `Robo's reply could not be completed${nudges ? ` after ${nudges} bridge nudge(s)` : ""}. Open the chat, check what already happened, press Try again if it fits, then attach again without resending.`
                  : `Robo has been idle without answering for ${Math.round(quietMs / 60_000)} min${nudges ? ` after ${nudges} bridge nudge(s)` : ""}. Open the chat, then attach again without resending.`),
            );
            break;
          }
          const typedBefore = this.browserNudgeTyped.has(turnId);
          const outcome = await this.browserSend(() =>
            chat.send(wrapBrowserNudge(idempotencyKey, publication?.landed), () => {
              if (!typedBefore) this.browserNudgesSent.set(turnId, nudges + 1);
              return true;
            }),
          );
          if (outcome === "typed") this.browserNudgeTyped.add(turnId);
          if (outcome === "sent") {
            this.browserNudgeTyped.delete(turnId);
            this.browserProgress.delete(turnId);
          }
          transientIdlePolls = 0;
          if (outcome !== "sent" && !(await pause())) break;
          continue;
        }
        if (receipt.state === "running" && !receipt.idleWithoutAnswer && quietMs >= recovery.busyStallMs) {
          uncertain(
            `Robo has shown as working for ${Math.round(quietMs / 60_000)} min with no visible progress. A sub-session may be stuck: open the chat and its sub-sessions, press Try again on any reply that could not be completed, then attach again without resending.`,
          );
          break;
        }
        if (receipt.state === "running" || receipt.state === "pending") {
          transientIdlePolls = 0;
        }
        if (receipt.state === "uncertain") {
          if (receipt.transientIdle && waitBudgetMs > 0 && transientIdlePolls < 2) {
            const remainingForConfirm = deadline - Date.now();
            if (remainingForConfirm <= 0) {
              if (accepted) break;
            } else {
              transientIdlePolls += 1;
              await delay(Math.min(remainingForConfirm, limits.pollMs));
              continue;
            }
          }
          uncertain(
            "The visible chat cannot tie a finished answer to this exact turn. Inspect the existing chat and attach again.",
          );
          break;
        }
        if (!(await pause())) {
          if (receipt.state === "pending") {
            uncertain(
              "The sent turn is not yet confirmed in the configured chat. Reopen it and attach without resending.",
            );
          }
          break;
        }
      }
    } catch (error) {
      if (!(error instanceof BridgeError)) throw error;
      if (error instanceof BrowserUnattachedBeforeTyping && ctx.store.releaseUnsentClaim(handoffId, turnId)) {
        submitted = false;
      }
      if (!submitted) {
        const attachAgain = isBrowserConnectFailure(error)
          ? `Nothing was typed and the turn is still prepared: attach to ${handoffId} again once Chrome is attached, and the request is sent once then.`
          : `When the chat is ready, attach to ${handoffId}.`;
        throw new BridgeError(
          error.code,
          error.message,
          error.remediation ? `${error.remediation} ${attachAgain}` : attachAgain,
        );
      }
      if (isBrowserConnectFailure(error)) unattached = error;
      else uncertain(error.remediation ? `${error.message} ${error.remediation}` : error.message);
    }
    if (reply) return ctx.finalizeSettledTurn({ session, turn, terminalReplyText: reply });
    const latest = ctx.requireLatestTurn(handoffId);
    const current = ctx.requireSession(handoffId);
    if (current.lifecycleStatus !== "running" && current.lifecycleStatus !== "uncertain") {
      return ctx.buildEnvelopeFromRecords(current, latest);
    }
    let publication: BrowserPublicationCheck | undefined;
    try {
      publication = await this.browserPublication(session, turn, false, ctx);
    } catch {
      // GitHub is only extra evidence here. The chat state stands on its own.
    }
    return ctx.buildRunningOrUncertainResult(
      current,
      latest,
      this.browserDirective(waiting, markedUncertain, publication?.landed, unattached),
    );
  }

  async abortTurn(): Promise<HandoffResultEnvelopeV2> {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      "A browser chat cannot safely stop a specific run. Inspect the chat; localOnly=true closes tracking without stopping Robo.",
    );
  }

  async close(): Promise<void> {
    await Promise.all([...this.browserChats.values()].map((chat) => chat.close()));
    this.browserChats.clear();
  }

  private quietBrowserTurnMs(turnId: string, progress: string | undefined): number {
    if (progress === undefined) return 0;
    const now = Date.now();
    const seen = this.browserProgress.get(turnId);
    if (seen?.progress === progress) return now - seen.since;
    this.browserProgress.set(turnId, { progress, since: now });
    return 0;
  }

  private browserRecoveryStep(turnId: string, health: Exclude<BrowserPageHealth, "ready">): BrowserRecoveryStep {
    const now = Date.now();
    const state = noteUnhealthy(this.browserRecovery.get(turnId) ?? noteHealthy(), now);
    this.browserRecovery.set(turnId, state);
    return decideBrowserRecovery(state, health, now, this.browserLimits);
  }

  private async browserPublication(
    session: SessionRecord,
    turn: TurnRecord,
    force: boolean,
    ctx: TransportHostContext,
  ): Promise<BrowserPublicationCheck | undefined> {
    const update = session.envelope.gitContext.updatePullRequest;
    if (turn.kind !== "authorize_publish" || !update || !session.expectedTreeSha) return undefined;
    const now = Date.now();
    const last = this.browserPublicationChecks.get(turn.turnId);
    if (last && (last.landed || (!force && now - last.at < this.browserLimits.publishCheckIntervalMs))) return last;
    const pr = await ctx.githubReconciler.reconcilePullRequestUpdate({
      repoId: session.repoId,
      url: update.url,
      expectedHeadSha: update.expectedHeadSha,
      publishedTreeSha: session.expectedTreeSha,
    });
    const check: BrowserPublicationCheck = { at: now, note: pr.note };
    if (pr.prState === "open_verified" && pr.headSha) {
      check.landed = { url: pr.prUrl, headSha: pr.headSha };
      ctx.store.recordPublicationLanded({ handoffId: session.handoffId, prUrl: pr.prUrl, now: new Date().toISOString() });
    } else if (pr.prState === "uncertain_in_flight" && pr.headSha && pr.headSha !== update.expectedHeadSha.toLowerCase()) {
      check.foreign = pr.note;
    }
    this.browserPublicationChecks.set(turn.turnId, check);
    return check;
  }

  private async browserSend(send: () => Promise<SendOutcome>): Promise<SendOutcome | "not_ready"> {
    try {
      return await send();
    } catch (error) {
      if (error instanceof BrowserNotReady) return "not_ready";
      throw error;
    }
  }

  private forgetBrowserTurn(turnId: string): void {
    this.browserProgress.delete(turnId);
    this.browserNudgesSent.delete(turnId);
    this.browserNudgeTyped.delete(turnId);
    this.browserRecovery.delete(turnId);
    this.browserUnsentSince.delete(turnId);
    this.browserPublicationChecks.delete(turnId);
  }

  private browserDirective(
    waiting: BrowserWaiting | undefined,
    markedUncertain: boolean,
    landed: { url: string; headSha: string } | undefined,
    unattached?: ChromeFailure,
  ): DirectiveOverride | undefined {
    const published = landed
      ? `The publication landed: ${landed.url} is at ${landed.headSha} with the verified tree, so do not authorize another publish. `
      : "";
    if (unattached) {
      return {
        action: "POLL_ATTACH",
        condition: "browser_not_attached",
        reason:
          `${published}${unattached.message} ${unattached.remediation ?? ""} No page was read, so the bridge left the turn as it was. ` +
          "Call bridge_handoff_attach again (allow Chrome's remote debugging prompt if it shows); nothing is resent and no nudge is typed.",
      };
    }
    if (waiting?.condition === "browser_offline" || waiting?.condition === "chat_unreachable") {
      return {
        action: "RESTORE_BROWSER",
        condition: waiting.condition,
        reason: published + browserRestoreStep(waiting.condition, waiting.health, waiting.reloads),
      };
    }
    if (markedUncertain) return undefined;
    if (waiting?.condition === "chat_loading" || waiting?.condition === "chat_disconnected") {
      const what =
        waiting.condition === "chat_loading"
          ? "is still loading"
          : "is reconnecting to its Gateway (it shows a saved conversation)";
      return {
        action: "POLL_ATTACH",
        condition: waiting.condition,
        reason:
          `${published}The chat ${what}. The bridge treats this as not yet observed, not as Robo stopping` +
          (waiting.reloads ? `, and reloaded the tab ${waiting.reloads} time(s)` : "") +
          `. Call bridge_handoff_attach again; nothing is resent and no nudge is typed while the chat is not ready.`,
      };
    }
    if (waiting?.condition === "request_typed_unsent") {
      return {
        action: "POLL_ATTACH",
        condition: "request_typed_unsent",
        reason: `${published}The request is typed in the chat but not sent yet, because the chat could not send it. The bridge presses send once, as soon as the chat is ready and idle. Call bridge_handoff_attach again.`,
      };
    }
    if (landed) {
      return {
        action: "POLL_ATTACH",
        condition: "published_reply_pending",
        reason: `${published}Robo's turn is still open, for example for the pull request description edit. Call bridge_handoff_attach again.`,
      };
    }
    return undefined;
  }
}
