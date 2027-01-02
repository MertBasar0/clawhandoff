import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { evaluateOrchestratorDirective } from "./directive.js";
import { inferTransportFromSessionKey } from "./target-identity.js";
import { BridgeError } from "./types.js";
import type { ExistingSessionBinding } from "./claude-design-types.js";
import type {
  DispatchState,
  HandoffEnvelopeV2,
  HandoffSummary,
  LifecycleStatus,
  ObservedResult,
  OrchestratorAction,
  OrchestratorDirective,
  ReconciledPrState,
  ReportedResult,
  SessionRecord,
  TurnKind,
  TurnRecord,
} from "./types.js";
import { isObservationActive, type BackgroundRecord } from "./background-observation.js";

interface ForegroundClaim {
  binding: string;
  ready: Extract<BackgroundRecord, {state:"observing"}>;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS handoff_sessions (
  handoff_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL,
  publisher_owner TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  local_repo_path TEXT,
  remote_url_or_path TEXT,
  pinned_base_commit_sha TEXT NOT NULL,
  pinned_source_commit_sha TEXT,
  source_remote_ref TEXT,
  expected_tree_sha TEXT,
  locked_paths_json TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  remote_session_key TEXT,
  remote_session_id TEXT,
  remote_session_url TEXT,
  worktree_name TEXT,
  lifecycle_status TEXT NOT NULL,
  max_autonomous_turns INTEGER NOT NULL,
  same_blocker_streak INTEGER NOT NULL DEFAULT 0,
  last_blocker_fingerprint TEXT,
  verified_publish_head_sha TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS handoff_turns (
  turn_id TEXT PRIMARY KEY,
  handoff_id TEXT NOT NULL REFERENCES handoff_sessions(handoff_id) ON DELETE CASCADE,
  turn_number INTEGER NOT NULL,
  kind TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  dispatch_state TEXT NOT NULL,
  run_id TEXT,
  prompt_text TEXT NOT NULL,
  create_params_json TEXT,
  raw_reply_text TEXT,
  reported_json TEXT,
  observed_json TEXT,
  directive_json TEXT,
  error_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(handoff_id, turn_number)
) STRICT;

CREATE TABLE IF NOT EXISTS foreground_turns (
  turn_id TEXT PRIMARY KEY REFERENCES handoff_turns(turn_id) ON DELETE CASCADE,
  binding TEXT NOT NULL,
  readiness TEXT NOT NULL,
  dispatch_ms INTEGER NOT NULL,
  result TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS publication_ledger (
  handoff_id TEXT PRIMARY KEY REFERENCES handoff_sessions(handoff_id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL,
  head_ref TEXT,
  head_sha TEXT,
  tree_sha TEXT,
  pr_state TEXT NOT NULL,
  pr_url TEXT,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_turns_handoff_num ON handoff_turns(handoff_id, turn_number);
`;

type RawRow = Record<string, unknown>;
type StoredDirective = Omit<OrchestratorDirective, "remainingTurnBudget"> & {
  remainingTurnBudget: number | null;
};

export class BridgeStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 5_000,
    });
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        this.db.exec("PRAGMA journal_mode = WAL;");
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/database is locked|SQLITE_BUSY/i.test(msg) || attempt === 4) throw err;
      }
    }
    this.withTransaction(() => {
      this.db.exec(SCHEMA_SQL);
      // Added after the first release. Older databases gain it in place; older bridges ignore it.
      this.ensureColumn("handoff_turns", "browser_resend_claimed", "INTEGER NOT NULL DEFAULT 0");
      this.ensureColumn("handoff_sessions", "target_fingerprint", "TEXT");
      this.ensureColumn("handoff_sessions", "request_fingerprint", "TEXT");
      this.ensureColumn("handoff_sessions", "existing_session_json", "TEXT");
    });
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as RawRow[];
    if (!columns.some((row) => row.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  /**
   * Claims the one automatic send of a browser request that was typed but never sent. Only a turn
   * whose send was already claimed can use it, and only once, across restarts.
   */
  claimBrowserResend(handoffId: string, turnId: string): boolean {
    return this.withTransaction(() => {
      const current = this.getLatestTurn(handoffId);
      if (current?.turnId !== turnId || current.dispatchState !== "uncertain") return false;
      return this.db.prepare(
        "UPDATE handoff_turns SET browser_resend_claimed = 1 WHERE turn_id = ? AND browser_resend_claimed = 0",
      ).run(turnId).changes === 1;
    });
  }

  browserResendClaimed(turnId: string): boolean {
    const row = this.db.prepare("SELECT browser_resend_claimed FROM handoff_turns WHERE turn_id = ?").get(turnId) as
      RawRow | undefined;
    return row?.browser_resend_claimed === 1;
  }

  /**
   * GitHub shows that an authorized update landed while the publishing turn is still open.
   * The pull request is then verified, so the publish gate refuses any further authorization.
   */
  recordPublicationLanded(params: { handoffId: string; prUrl: string; now: string }): void {
    this.db.prepare(`UPDATE publication_ledger SET pr_state = 'open_verified', pr_url = ?, updated_at = ?
      WHERE handoff_id = ?`).run(params.prUrl, params.now, params.handoffId);
  }

  close(): void {
    this.db.close();
  }

  /** Synchronous-only commit section. Never run async work inside fn. */
  withTransaction<T>(fn: () => T, mode: "read" | "write" = "write"): T {
    this.db.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if SQLite already rolled back.
      }
      throw err;
    }
  }

  getSessionByRequestId(requestId: string): SessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM handoff_sessions WHERE request_id = ?")
      .get(requestId) as RawRow | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  getSession(handoffId: string): SessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM handoff_sessions WHERE handoff_id = ?")
      .get(handoffId) as RawRow | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  listSessions(params?: {
    targetId?: string;
    lifecycleStatus?: LifecycleStatus;
    limit?: number;
  }): HandoffSummary[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (params?.targetId) {
      clauses.push("s.target_id = ?");
      args.push(params.targetId);
    }
    if (params?.lifecycleStatus) {
      clauses.push("s.lifecycle_status = ?");
      args.push(params.lifecycleStatus);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.floor(params?.limit ?? 50)));
    args.push(limit);

    const rows = this.db
      .prepare(
        `SELECT
           s.handoff_id,
           s.request_id,
           s.workspace_id,
           s.target_id,
           s.title,
           s.mode,
           s.publisher_owner,
           s.repo_id,
           s.remote_session_key,
           s.remote_session_url,
           s.lifecycle_status,
           s.created_at,
           s.updated_at,
           t.turn_id,
           t.turn_number,
           t.dispatch_state,
           t.raw_reply_text,
           t.reported_json,
           t.directive_json,
           p.pr_state,
           p.pr_url
         FROM handoff_sessions s
         LEFT JOIN handoff_turns t
           ON t.handoff_id = s.handoff_id
          AND t.turn_number = (
            SELECT MAX(t2.turn_number)
            FROM handoff_turns t2
            WHERE t2.handoff_id = s.handoff_id
          )
         LEFT JOIN publication_ledger p
           ON p.handoff_id = s.handoff_id
         ${whereSql}
         ORDER BY s.updated_at DESC, s.rowid DESC
         LIMIT ?`,
      )
      .all(...args) as RawRow[];

    return rows.map((row) => {
      const remoteSessionKey =
        typeof row.remote_session_key === "string" ? row.remote_session_key : undefined;
      const dispatchState =
        typeof row.dispatch_state === "string" ? (row.dispatch_state as DispatchState) : undefined;
      const verificationPending =
        (dispatchState === "dispatched" || dispatchState === "uncertain") &&
        typeof row.raw_reply_text === "string" &&
        row.raw_reply_text.length > 0 &&
        typeof row.reported_json === "string" &&
        row.reported_json.length > 0;
      const directive =
        typeof row.directive_json === "string"
          ? (JSON.parse(row.directive_json) as { action?: OrchestratorAction })
          : undefined;
      return {
        handoffId: String(row.handoff_id),
        requestId: String(row.request_id),
        workspaceId: String(row.workspace_id),
        targetId: String(row.target_id),
        transport: inferTransportFromSessionKey(remoteSessionKey),
        title: String(row.title),
        mode: row.mode as SessionRecord["mode"],
        publisherOwner: row.publisher_owner as SessionRecord["publisherOwner"],
        repoId: String(row.repo_id),
        ...(remoteSessionKey ? { remoteSessionKey } : {}),
        ...(typeof row.remote_session_url === "string"
          ? { remoteSessionUrl: row.remote_session_url }
          : {}),
        lifecycleStatus: row.lifecycle_status as LifecycleStatus,
        turnNumber: typeof row.turn_number === "number" ? row.turn_number : 0,
        ...(typeof row.turn_id === "string" ? { turnId: row.turn_id } : {}),
        ...(dispatchState ? { dispatchState } : {}),
        verificationPending,
        ...(directive?.action ? { directiveAction: directive.action } : {}),
        reconciledPrState: (row.pr_state as ReconciledPrState) ?? "none",
        ...(typeof row.pr_url === "string" ? { reconciledPrUrl: row.pr_url } : {}),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    });
  }

  // An existing browser or desktop chat has one shared conversation serialized across handoffs.
  private assertBrowserChatIdle(key: string | undefined, ownHandoffId: string): void {
    if (
      !key?.startsWith("browser:") &&
      !key?.startsWith("desktop:") &&
      !key?.startsWith("antigravity-desktop:")
    ) {
      return;
    }
    const active = this.db.prepare(
      `SELECT handoff_id FROM handoff_sessions WHERE remote_session_key = ? AND handoff_id != ?
       AND lifecycle_status IN ('running', 'uncertain') LIMIT 1`,
    ).get(key, ownHandoffId);
    if (active) {
      const label = key.startsWith("antigravity-desktop:")
        ? "Antigravity desktop chat"
        : key.startsWith("desktop:")
          ? "Desktop chat"
          : "Browser chat";
      throw new BridgeError(
        "BUSY_ACTIVE_TURN",
        `${label} already has an unfinished turn. Attach to handoff "${active.handoff_id}" first.`,
      );
    }
  }

  createInitialIntent(params: {
    session: SessionRecord;
    turn: {
      turnId: string;
      idempotencyKey: string;
      promptText: string;
      createParamsJson?: string;
      now: string;
    };
  }): void {
    const { session: s, turn: t } = params;
    this.withTransaction(() => {
      this.assertBrowserChatIdle(s.remoteSessionKey, s.handoffId);
      this.db
        .prepare(
          `INSERT INTO handoff_sessions (
            handoff_id, request_id, workspace_id, target_id, title, mode, publisher_owner,
            repo_id, local_repo_path, remote_url_or_path, pinned_base_commit_sha,
            pinned_source_commit_sha, source_remote_ref, expected_tree_sha, locked_paths_json,
            envelope_json, remote_session_key, remote_session_id, remote_session_url,
            target_fingerprint, request_fingerprint, existing_session_json,
            worktree_name, lifecycle_status, max_autonomous_turns, same_blocker_streak,
            last_blocker_fingerprint, verified_publish_head_sha, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          s.handoffId,
          s.requestId,
          s.workspaceId,
          s.targetId,
          s.title,
          s.mode,
          s.publisherOwner,
          s.repoId,
          s.localRepoPath ?? null,
          s.remoteUrlOrPath ?? null,
          s.pinnedBaseCommitSha,
          s.pinnedSourceCommitSha ?? null,
          s.sourceRemoteRef ?? null,
          s.expectedTreeSha ?? null,
          JSON.stringify(s.lockedPaths),
          JSON.stringify(s.envelope),
          s.remoteSessionKey ?? null,
          s.remoteSessionId ?? null,
          s.remoteSessionUrl ?? null,
          s.targetFingerprint ?? null,
          s.requestFingerprint ?? null,
          s.existingSession ? JSON.stringify(s.existingSession) : null,
          s.worktreeName ?? null,
          s.lifecycleStatus,
          0, // Older SQLite schemas require an integer here. The bridge ignores this column.
          s.sameBlockerStreak,
          s.lastBlockerFingerprint ?? null,
          s.verifiedPublishHeadSha ?? null,
          s.createdAt,
          s.updatedAt,
        );

      this.db
        .prepare(
          `INSERT INTO handoff_turns (
            turn_id, handoff_id, turn_number, kind, idempotency_key, dispatch_state,
            run_id, prompt_text, create_params_json,
            created_at, updated_at
          ) VALUES (?, ?, 1, 'initial', ?, 'prepared', NULL, ?, ?, ?, ?)`,
        )
        .run(
          t.turnId,
          s.handoffId,
          t.idempotencyKey,
          t.promptText,
          t.createParamsJson ?? null,
          t.now,
          t.now,
        );

      this.db
        .prepare(
          `INSERT INTO publication_ledger (
            handoff_id, repo_id, head_ref, head_sha, tree_sha, pr_state, pr_url, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'none', NULL, ?)`,
        )
        .run(
          s.handoffId,
          s.repoId,
          s.sourceRemoteRef ?? null,
          s.pinnedSourceCommitSha ?? null,
          s.expectedTreeSha ?? null,
          t.now,
        );
    });
  }

  createFollowupIntent(params: {
    handoffId: string;
    turnId: string;
    turnNumber: number;
    kind: TurnKind;
    idempotencyKey: string;
    promptText: string;
    updatedLocalRepoPath?: string;
    updatedSourceCommitSha?: string;
    updatedSourceRemoteRef?: string;
    updatedExpectedTreeSha?: string;
    evidenceRefs?: HandoffEnvelopeV2["priorEvidence"];
    markPublishInFlight?: boolean;
    authorizedHead?: { ref: string; sha: string; treeSha: string };
    retryOfPublishTurnNumber?: number;
    now: string;
  }): void {
    this.withTransaction(() => {
      const session = this.getSession(params.handoffId);
      const latest = this.getLatestTurn(params.handoffId);
      if (!session || !latest || latest.turnNumber + 1 !== params.turnNumber ||
          (session.lifecycleStatus !== "settled" && session.lifecycleStatus !== "failed")) {
        throw new BridgeError("BUSY_ACTIVE_TURN", "The handoff changed during preparation. Attach to its latest turn.");
      }
      this.assertBrowserChatIdle(session.remoteSessionKey, params.handoffId);
      if (params.authorizedHead) {
        const ledger = this.getPublicationLedger(params.handoffId);
        if (ledger.prState !== "none" || ledger.headRef !== params.authorizedHead.ref ||
            ledger.headSha !== params.authorizedHead.sha || ledger.treeSha !== params.authorizedHead.treeSha ||
            session.verifiedPublishHeadSha !== params.authorizedHead.sha ||
            latest.directive?.action !== "AUTHORIZE_REMOTE_PUBLISH") {
          throw new BridgeError("PUBLISH_GATE_BLOCKED", "The verified publication changed during preparation. Reconcile the current turn.");
        }
        if (ledger.attempted || params.retryOfPublishTurnNumber !== undefined) {
          const prior = this.db.prepare(
            `SELECT * FROM handoff_turns WHERE handoff_id = ? AND kind = 'authorize_publish'
             ORDER BY turn_number DESC LIMIT 1`,
          ).get(params.handoffId) as RawRow | undefined;
          const previous = prior && this.mapTurn(prior, false);
          const reported = previous?.reported;
          // A stale PR head alone cannot rule out queued work. The caller must confirm the
          // pre-admission tool error and identify the same rejected turn recorded by the bridge.
          if (!session.envelope.gitContext.updatePullRequest || previous?.dispatchState !== "settled" ||
              previous.observed?.reconciledPrState !== "none" ||
              previous.observed.observedHeadSha !== ledger.headSha ||
              previous.observed.observedTreeSha !== ledger.treeSha || reported?.disposition !== "blocked" ||
              reported.prUrl || reported.candidateRef !== ledger.headRef ||
              reported.candidateCommitSha?.toLowerCase() !== ledger.headSha ||
              !reported.blockers.some((blocker) => /^invalid sessions\.github\.publish params: \S/u.test(blocker))) {
            throw new BridgeError("PUBLISH_GATE_BLOCKED", "No settled request-validation rejection for this candidate was recorded on the last publish turn.");
          }
          if (params.retryOfPublishTurnNumber !== previous.turnNumber) {
            throw new BridgeError("PUBLISH_GATE_BLOCKED", `Confirm the pre-admission rejection in the target tool result, then set retryOfPublishTurnNumber to ${previous.turnNumber}.`);
          }
        }
      }
      const evidence = new Map(session.envelope.priorEvidence.map((item) => [item.sourceRef, item]));
      for (const item of params.evidenceRefs ?? []) {
        evidence.set(item.sourceRef.trim(), { ...item, sourceRef: item.sourceRef.trim() });
      }
      const envelope: HandoffEnvelopeV2 = {
        ...session.envelope,
        gitContext: {
          ...session.envelope.gitContext,
          ...(params.updatedLocalRepoPath ? { localRepoPath: params.updatedLocalRepoPath } : {}),
          ...(params.updatedSourceCommitSha ? { pinnedSourceCommitSha: params.updatedSourceCommitSha } : {}),
          ...(params.updatedSourceRemoteRef ? { sourceRemoteRef: params.updatedSourceRemoteRef } : {}),
          ...(params.updatedExpectedTreeSha ? { expectedTreeSha: params.updatedExpectedTreeSha } : {}),
        },
        priorEvidence: [...evidence.values()],
      };
      this.db
        .prepare(
          `UPDATE handoff_sessions
           SET envelope_json = ?, lifecycle_status = 'running',
               local_repo_path = COALESCE(?, local_repo_path),
               pinned_source_commit_sha = COALESCE(?, pinned_source_commit_sha),
               source_remote_ref = COALESCE(?, source_remote_ref),
               expected_tree_sha = COALESCE(?, expected_tree_sha),
               updated_at = ?
           WHERE handoff_id = ?`,
        )
        .run(
          JSON.stringify(envelope),
          params.updatedLocalRepoPath ?? null,
          params.updatedSourceCommitSha ?? null,
          params.updatedSourceRemoteRef ?? null,
          params.updatedExpectedTreeSha ?? null,
          params.now,
          params.handoffId,
        );

      this.db
        .prepare(
          `INSERT INTO handoff_turns (
            turn_id, handoff_id, turn_number, kind, idempotency_key, dispatch_state,
            run_id, prompt_text, create_params_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'prepared', NULL, ?, NULL, ?, ?)`,
        )
        .run(
          params.turnId,
          params.handoffId,
          params.turnNumber,
          params.kind,
          params.idempotencyKey,
          params.promptText,
          params.now,
          params.now,
        );

      if (params.markPublishInFlight) {
        this.db
          .prepare(
            `UPDATE publication_ledger
             SET pr_state = 'uncertain_in_flight', updated_at = ?
             WHERE handoff_id = ? AND pr_state != 'open_verified'`,
          )
          .run(params.now, params.handoffId);
      }
    });
  }

  /** Call inside withTransaction, after rechecking the commit's invariants there. */
  insertArtifactCommitTurn(params: {
    handoffId: string;
    turnId: string;
    turnNumber: number;
    dispatchState: "settled" | "uncertain";
    createParamsJson: string;
    observed: ObservedResult;
    directive: OrchestratorDirective;
    errorText?: string;
    now: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO handoff_turns (
          turn_id, handoff_id, turn_number, kind, idempotency_key, dispatch_state,
          run_id, prompt_text, create_params_json, observed_json, directive_json, error_text,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'commit_artifact', ?, ?, NULL, '', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.turnId,
        params.handoffId,
        params.turnNumber,
        `artifact-commit:${params.turnId}`,
        params.dispatchState,
        params.createParamsJson,
        JSON.stringify(params.observed),
        JSON.stringify(params.directive),
        params.errorText ?? null,
        params.now,
        params.now,
      );
    this.db
      .prepare("UPDATE handoff_sessions SET lifecycle_status = ?, updated_at = ? WHERE handoff_id = ?")
      .run(params.dispatchState, params.now, params.handoffId);
  }

  /** Call inside withTransaction. Only an uncertain commit turn can change. */
  updateArtifactCommitTurn(params: {
    handoffId: string;
    turnId: string;
    dispatchState: "settled" | "failed" | "uncertain";
    createParamsJson: string;
    observed: ObservedResult;
    directive: OrchestratorDirective;
    errorText?: string;
    now: string;
  }): void {
    const changed = this.db
      .prepare(
        `UPDATE handoff_turns
         SET dispatch_state = ?, create_params_json = ?, observed_json = ?, directive_json = ?,
             error_text = ?, updated_at = ?
         WHERE turn_id = ? AND handoff_id = ? AND kind = 'commit_artifact' AND dispatch_state = 'uncertain'`,
      )
      .run(
        params.dispatchState,
        params.createParamsJson,
        JSON.stringify(params.observed),
        JSON.stringify(params.directive),
        params.errorText ?? null,
        params.now,
        params.turnId,
        params.handoffId,
      ).changes;
    if (changed !== 1) {
      throw new BridgeError("RECONCILIATION_UNCERTAIN", "The artifact commit changed. Attach to check its current state.");
    }
    this.db
      .prepare("UPDATE handoff_sessions SET lifecycle_status = ?, updated_at = ? WHERE handoff_id = ?")
      .run(params.dispatchState, params.now, params.handoffId);
  }

  /** Whether any settled review of this digest, for any turn of the handoff, asked for a revision. */
  hasReviseVerdict(handoffId: string, artifactSha256: string): boolean {
    return this.db
      .prepare(
        `SELECT 1 FROM handoff_sessions s JOIN handoff_turns t ON t.handoff_id = s.handoff_id
         WHERE s.mode = 'review_artifact' AND t.dispatch_state = 'settled'
           AND json_extract(s.envelope_json, '$.reviewOf.handoffId') = ?
           AND json_extract(s.envelope_json, '$.reviewOf.artifactSha256') = ?
           AND json_extract(t.reported_json, '$.verdict') = 'REVISE'
         LIMIT 1`,
      )
      .get(handoffId, artifactSha256) !== undefined;
  }

  bindRemoteSessionId(handoffId: string, remoteSessionId: string, now: string): void {
    this.db
      .prepare(
        `UPDATE handoff_sessions
         SET remote_session_id = COALESCE(?, remote_session_id),
             updated_at = ?
         WHERE handoff_id = ?`,
      )
      .run(remoteSessionId, now, handoffId);
  }

  readForeground(turnId: string): (ForegroundClaim & {dispatchAt: number; result?: BackgroundRecord}) | undefined {
    const row = this.db.prepare("SELECT * FROM foreground_turns WHERE turn_id=?").get(turnId);
    if (!row) return undefined;
    return {
      binding: String(row.binding), ready: JSON.parse(String(row.readiness)),
      dispatchAt: Number(row.dispatch_ms), result: row.result ? JSON.parse(String(row.result)) : undefined,
    };
  }

  finishForeground(turnId: string, binding: string, result: BackgroundRecord): void {
    this.db.prepare(`UPDATE foreground_turns SET result=? WHERE turn_id=? AND binding=? AND result IS NULL
      AND EXISTS (SELECT 1 FROM handoff_turns WHERE turn_id=? AND dispatch_state IN ('aborted','failed','settled'))`)
      .run(JSON.stringify(result), turnId, binding, turnId);
  }

  // Claim before I/O: a crash after this point means acceptance is unknown, never safe to replay.
  claimDispatch(handoffId: string, turnId: string, foreground?: ForegroundClaim): boolean {
    return this.withTransaction(() => {
      const changed = this.db.prepare(
        "UPDATE handoff_turns SET dispatch_state = 'uncertain' WHERE turn_id = ? AND handoff_id = ? AND dispatch_state = 'prepared'",
      ).run(turnId,handoffId).changes;
      if (changed) {
        if (foreground) {
          // Time is checked inside the claim transaction, after any lock wait.
          const now = Date.now();
          if (!isObservationActive(foreground.ready, now)) {
            throw new BridgeError("INVALID_CONTRACT_CONFLICT", "The foreground observation is outside its dispatch window.");
          }
          this.db.prepare("INSERT INTO foreground_turns(turn_id,binding,readiness,dispatch_ms) VALUES (?,?,?,?)")
            .run(turnId, foreground.binding, JSON.stringify(foreground.ready), now);
        }
        this.db.prepare("UPDATE handoff_sessions SET lifecycle_status = 'uncertain' WHERE handoff_id = ?")
          .run(handoffId);
      }
      return changed === 1;
    });
  }

  /**
   * Undoes `claimDispatch` for a request that provably never left the bridge, such as a browser
   * request whose typing failed because Chrome could not be attached. Only a bare claim (no run, no
   * recorded reason) goes back to `prepared`, so the next attach sends it once.
   */
  releaseUnsentClaim(handoffId: string, turnId: string): boolean {
    return this.withTransaction(() => {
      const changed = this.db.prepare(
        `UPDATE handoff_turns SET dispatch_state = 'prepared'
         WHERE turn_id = ? AND handoff_id = ? AND dispatch_state = 'uncertain' AND run_id IS NULL AND error_text IS NULL
           AND raw_reply_text IS NULL AND browser_resend_claimed = 0`,
      ).run(turnId, handoffId).changes;
      if (changed) {
        this.db.prepare("DELETE FROM foreground_turns WHERE turn_id=? AND result IS NULL").run(turnId);
        this.db.prepare("UPDATE handoff_sessions SET lifecycle_status = 'running' WHERE handoff_id = ? AND lifecycle_status = 'uncertain'")
          .run(handoffId);
      }
      return changed === 1;
    });
  }

  recordDispatched(params: {
    handoffId: string;
    turnId: string;
    remoteSessionKey: string;
    remoteSessionId?: string;
    remoteSessionUrl?: string;
    runId: string;
    now: string;
  }): void {
    this.withTransaction(() => {
      const current = this.getLatestTurn(params.handoffId);
      if (current?.turnId !== params.turnId || current.rawReplyText ||
          (current.dispatchState !== "uncertain" && current.dispatchState !== "dispatch_pending")) return;
      this.db
        .prepare(
          `UPDATE handoff_sessions
           SET remote_session_key = ?,
               remote_session_id = COALESCE(?, remote_session_id),
               remote_session_url = COALESCE(?, remote_session_url),
               lifecycle_status = 'running',
               updated_at = ?
           WHERE handoff_id = ?`,
        )
        .run(
          params.remoteSessionKey,
          params.remoteSessionId ?? null,
          params.remoteSessionUrl ?? null,
          params.now,
          params.handoffId,
        );

      this.db
        .prepare(
          `UPDATE handoff_turns
           SET dispatch_state = 'dispatched',
               run_id = ?,
               error_text = NULL,
               updated_at = ?
           WHERE turn_id = ?`,
        )
        .run(params.runId, params.now, params.turnId);
    });
  }

  markTurnUncertain(params: {
    handoffId: string;
    turnId: string;
    errorText: string;
    observed?: ObservedResult;
    directive?: OrchestratorDirective;
    now: string;
  }): void {
    this.withTransaction(() => {
      const current = this.getLatestTurn(params.handoffId);
      if (current?.turnId !== params.turnId || current.rawReplyText || current.dispatchState === "settled" ||
          current.dispatchState === "failed" || current.dispatchState === "aborted") return;
      this.db
        .prepare(
          `UPDATE handoff_sessions
           SET lifecycle_status = 'uncertain', updated_at = ?
           WHERE handoff_id = ?`,
        )
        .run(params.now, params.handoffId);

      this.db
        .prepare(
          `UPDATE handoff_turns
           SET dispatch_state = 'uncertain',
               error_text = ?,
               observed_json = COALESCE(?, observed_json),
               directive_json = COALESCE(?, directive_json),
               updated_at = ?
           WHERE turn_id = ?`,
        )
        .run(
          params.errorText,
          params.observed ? JSON.stringify(params.observed) : null,
          params.directive ? JSON.stringify(params.directive) : null,
          params.now,
          params.turnId,
        );
    });
  }

  updateTurnObservation(params: {
    handoffId: string;
    turnId: string;
    observed: ObservedResult;
    directive?: OrchestratorDirective;
    errorText?: string;
    now: string;
  }): void {
    this.withTransaction(() => {
      const current = this.getLatestTurn(params.handoffId);
      if (current?.turnId !== params.turnId || current.rawReplyText !== undefined ||
          current.dispatchState === "settled" || current.dispatchState === "failed" ||
          current.dispatchState === "aborted") return;
      this.db
        .prepare(
          `UPDATE handoff_turns
           SET observed_json = ?,
               directive_json = COALESCE(?, directive_json),
               error_text = COALESCE(?, error_text),
               updated_at = ?
           WHERE turn_id = ?`,
        )
        .run(
          JSON.stringify(params.observed),
          params.directive ? JSON.stringify(params.directive) : null,
          params.errorText ?? null,
          params.now,
          params.turnId,
        );
      this.db
        .prepare("UPDATE handoff_sessions SET updated_at = ? WHERE handoff_id = ?")
        .run(params.now, params.handoffId);
    });
  }

  /** The first terminal reply belongs to this turn, even if verification or the process fails. */
  checkpointReply(turn: TurnRecord, rawReply: string, reported: ReportedResult, now: string): void {
    this.db.prepare(`UPDATE handoff_turns SET raw_reply_text = ?, reported_json = ?, error_text = NULL, updated_at = ?
      WHERE turn_id = ? AND handoff_id = ? AND dispatch_state IN ('dispatched', 'uncertain')
      AND raw_reply_text IS NULL`).run(rawReply, JSON.stringify(reported), now, turn.turnId, turn.handoffId);
  }

  recordVerificationError(turn: TurnRecord, message: string): void {
    this.db.prepare(`UPDATE handoff_turns SET error_text = ?, updated_at = ?
      WHERE turn_id = ? AND handoff_id = ? AND dispatch_state IN ('dispatched', 'uncertain')
      AND raw_reply_text IS NOT NULL`).run(message, new Date().toISOString(), turn.turnId, turn.handoffId);
  }

  settleTurn(params: {
    handoffId: string;
    turnId: string;
    lifecycleStatus: LifecycleStatus;
    dispatchState: DispatchState;
    rawReplyText?: string;
    reported?: ReportedResult;
    observed: ObservedResult;
    directive: OrchestratorDirective;
    sameBlockerStreak: number;
    lastBlockerFingerprint?: string;
    verifiedPublishHeadSha?: string;
    headRef?: string;
    errorText?: string;
    allowPrepared?: boolean;
    now: string;
  }): void {
    this.withTransaction(() => {
      const current = this.getLatestTurn(params.handoffId);
      const canSettle =
        current?.turnId === params.turnId &&
        (current.dispatchState === "dispatched" ||
          current.dispatchState === "uncertain" ||
          (params.allowPrepared === true && current.dispatchState === "prepared"));
      if (!canSettle) return;
      if (current.rawReplyText && params.dispatchState === "failed") return;
      this.db
        .prepare(
          `UPDATE handoff_sessions
           SET lifecycle_status = ?,
               same_blocker_streak = ?,
               last_blocker_fingerprint = ?,
               verified_publish_head_sha = ?,
               updated_at = ?
           WHERE handoff_id = ?`,
        )
        .run(
          params.lifecycleStatus,
          params.sameBlockerStreak,
          params.lastBlockerFingerprint ?? null,
          params.verifiedPublishHeadSha ?? null,
          params.now,
          params.handoffId,
        );

      this.db
        .prepare(
          `UPDATE handoff_turns
           SET dispatch_state = ?,
               raw_reply_text = COALESCE(?, raw_reply_text),
               reported_json = ?,
               observed_json = ?,
               directive_json = ?,
               error_text = ?,
               updated_at = ?
           WHERE turn_id = ?`,
        )
        .run(
          params.dispatchState,
          params.rawReplyText ?? null,
          params.reported ? JSON.stringify(params.reported) : null,
          JSON.stringify(params.observed),
          JSON.stringify(params.directive),
          params.errorText ?? null,
          params.now,
          params.turnId,
        );

      this.recordPublicationObservation(params);
    });
  }

  updateVerifiedGitSnapshot(params: {
    handoffId: string;
    turnId?: string;
    observed: ObservedResult;
    directive: OrchestratorDirective;
    verifiedPublishHeadSha?: string;
    headRef?: string;
    now: string;
  }): void {
    this.withTransaction(() => {
      const latest = this.getLatestTurn(params.handoffId);
      if (params.turnId && (latest?.turnId !== params.turnId ||
          (latest.dispatchState !== "settled" && latest.dispatchState !== "failed"))) {
        throw new BridgeError("BUSY_ACTIVE_TURN", "The handoff advanced while verifying. Attach to its latest turn.");
      }
      this.db
        .prepare(
          `UPDATE handoff_sessions
           SET verified_publish_head_sha = ?, updated_at = ?
           WHERE handoff_id = ?`,
        )
        .run(params.verifiedPublishHeadSha ?? null, params.now, params.handoffId);

      if (params.turnId) {
        this.db
          .prepare(
            `UPDATE handoff_turns
             SET observed_json = ?, directive_json = ?, updated_at = ?
             WHERE turn_id = ?`,
          )
          .run(
            JSON.stringify(params.observed),
            JSON.stringify(params.directive),
            params.now,
            params.turnId,
          );
      }

      this.recordPublicationObservation(params);
    });
  }

  private recordPublicationObservation(params: {
    handoffId: string; headRef?: string; observed: ObservedResult; now: string;
  }): void {
    // Once authorization was sent, reconcile against its pinned ref/SHA, even if the branch moves.
    const { attempted } = this.getPublicationLedger(params.handoffId);
    this.db.prepare(`UPDATE publication_ledger SET head_ref = COALESCE(?, head_ref),
      head_sha = COALESCE(?, head_sha), tree_sha = COALESCE(?, tree_sha),
      pr_state = ?, pr_url = ?, updated_at = ? WHERE handoff_id = ?`).run(
      attempted ? null : params.headRef ?? null,
      attempted ? null : params.observed.observedHeadSha ?? null,
      attempted ? null : params.observed.observedTreeSha ?? null,
      params.observed.reconciledPrState, params.observed.reconciledPrUrl ?? null,
      params.now, params.handoffId,
    );
  }

  markAborted(handoffId: string, turnId: string, reason: string, now: string, expectedState: DispatchState = "dispatched", allowSavedReply = false): boolean {
    return this.withTransaction(() => {
      const changed = this.db.prepare(
        `UPDATE handoff_turns SET dispatch_state = 'aborted', error_text = ?, updated_at = ?
         WHERE turn_id = ? AND handoff_id = ? AND dispatch_state = ? AND (raw_reply_text IS NULL OR ? = 1)`,
      ).run(reason, now, turnId, handoffId, expectedState, Number(allowSavedReply)).changes;
      if (changed) {
        this.db.prepare("UPDATE handoff_sessions SET lifecycle_status = 'aborted', updated_at = ? WHERE handoff_id = ?")
          .run(now, handoffId);
      }
      return changed === 1;
    });
  }

  getLatestTurn(handoffId: string): TurnRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM handoff_turns
         WHERE handoff_id = ?
         ORDER BY turn_number DESC
         LIMIT 1`,
      )
      .get(handoffId) as RawRow | undefined;
    return row ? this.mapTurn(row, true) : undefined;
  }

  getTurnByNumber(handoffId: string, turnNumber: number): TurnRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM handoff_turns
         WHERE handoff_id = ? AND turn_number = ?`,
      )
      .get(handoffId, turnNumber) as RawRow | undefined;
    return row ? this.mapTurn(row, true) : undefined;
  }

  updateTurnCreateParams(
    handoffId: string,
    turnId: string,
    createParamsJson: string,
    now: string,
  ): void {
    this.withTransaction(() => {
      this.db
        .prepare(
          `UPDATE handoff_turns
           SET create_params_json = ?, updated_at = ?
           WHERE turn_id = ? AND handoff_id = ?`,
        )
        .run(createParamsJson, now, turnId, handoffId);
    });
  }

  listTurns(handoffId: string): TurnRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM handoff_turns
         WHERE handoff_id = ?
         ORDER BY turn_number ASC`,
      )
      .all(handoffId) as RawRow[];
    return rows.map((row, index) => this.mapTurn(row, index === rows.length - 1));
  }

  getPublicationLedger(handoffId: string): {
    prState: ReconciledPrState;
    prUrl?: string;
    headRef?: string;
    headSha?: string;
    treeSha?: string;
    attempted?: boolean;
    updatedAt?: string;
  } {
    const row = this.db
      .prepare(`SELECT p.*, EXISTS(SELECT 1 FROM handoff_turns t WHERE t.handoff_id = p.handoff_id
        AND t.kind = 'authorize_publish') AS attempted FROM publication_ledger p WHERE p.handoff_id = ?`)
      .get(handoffId) as RawRow | undefined;
    if (!row) {
      return { prState: "none" };
    }
    return {
      attempted: row.attempted === 1,
      prState: (row.pr_state as ReconciledPrState) ?? "none",
      prUrl: typeof row.pr_url === "string" ? row.pr_url : undefined,
      headRef: typeof row.head_ref === "string" ? row.head_ref : undefined,
      headSha: typeof row.head_sha === "string" ? row.head_sha : undefined,
      treeSha: typeof row.tree_sha === "string" ? row.tree_sha : undefined,
      updatedAt: typeof row.updated_at === "string" ? row.updated_at : undefined,
    };
  }

  private mapSession(row: RawRow): SessionRecord {
    return {
      handoffId: String(row.handoff_id),
      requestId: String(row.request_id),
      workspaceId: String(row.workspace_id),
      targetId: String(row.target_id),
      title: String(row.title),
      mode: row.mode as SessionRecord["mode"],
      publisherOwner: row.publisher_owner as SessionRecord["publisherOwner"],
      repoId: String(row.repo_id),
      localRepoPath: typeof row.local_repo_path === "string" ? row.local_repo_path : undefined,
      remoteUrlOrPath:
        typeof row.remote_url_or_path === "string" ? row.remote_url_or_path : undefined,
      pinnedBaseCommitSha: String(row.pinned_base_commit_sha),
      pinnedSourceCommitSha:
        typeof row.pinned_source_commit_sha === "string"
          ? row.pinned_source_commit_sha
          : undefined,
      sourceRemoteRef:
        typeof row.source_remote_ref === "string" ? row.source_remote_ref : undefined,
      expectedTreeSha:
        typeof row.expected_tree_sha === "string" ? row.expected_tree_sha : undefined,
      lockedPaths: JSON.parse(String(row.locked_paths_json)) as string[],
      envelope: JSON.parse(String(row.envelope_json)) as HandoffEnvelopeV2,
      remoteSessionKey:
        typeof row.remote_session_key === "string" ? row.remote_session_key : undefined,
      remoteSessionId:
        typeof row.remote_session_id === "string" ? row.remote_session_id : undefined,
      remoteSessionUrl:
        typeof row.remote_session_url === "string" ? row.remote_session_url : undefined,
      targetFingerprint:
        typeof row.target_fingerprint === "string" ? row.target_fingerprint : undefined,
      requestFingerprint:
        typeof row.request_fingerprint === "string" ? row.request_fingerprint : undefined,
      existingSession:
        typeof row.existing_session_json === "string"
          ? (JSON.parse(row.existing_session_json) as ExistingSessionBinding)
          : undefined,
      worktreeName: typeof row.worktree_name === "string" ? row.worktree_name : undefined,
      lifecycleStatus: row.lifecycle_status as LifecycleStatus,
      maxAutonomousTurns: null,
      sameBlockerStreak: Number(row.same_blocker_streak),
      lastBlockerFingerprint:
        typeof row.last_blocker_fingerprint === "string"
          ? row.last_blocker_fingerprint
          : undefined,
      verifiedPublishHeadSha:
        typeof row.verified_publish_head_sha === "string"
          ? row.verified_publish_head_sha
          : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapTurn(row: RawRow, isLatest: boolean): TurnRecord {
    const saved = typeof row.directive_json === "string"
      ? JSON.parse(row.directive_json) as StoredDirective
      : undefined;
    const turn: TurnRecord = {
      turnId: String(row.turn_id),
      handoffId: String(row.handoff_id),
      turnNumber: Number(row.turn_number),
      kind: row.kind as TurnKind,
      idempotencyKey: String(row.idempotency_key),
      dispatchState: row.dispatch_state as DispatchState,
      runId: typeof row.run_id === "string" ? row.run_id : undefined,
      promptText: String(row.prompt_text),
      createParamsJson:
        typeof row.create_params_json === "string" ? row.create_params_json : undefined,
      rawReplyText: typeof row.raw_reply_text === "string" ? row.raw_reply_text : undefined,
      reported:
        typeof row.reported_json === "string"
          ? (JSON.parse(row.reported_json) as ReportedResult)
          : undefined,
      observed:
        typeof row.observed_json === "string"
          ? (JSON.parse(row.observed_json) as ObservedResult)
          : undefined,
      directive: saved && { ...saved, remainingTurnBudget: null },
      errorText: typeof row.error_text === "string" ? row.error_text : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
    if (isLatest && saved?.remainingTurnBudget === 0 && saved.action === "ESCALATE_TO_HUMAN" &&
        turn.dispatchState === "settled" && turn.observed) {
      const session = this.getSession(turn.handoffId);
      if (session) {
        // Older releases could escalate solely because the counter reached zero.
        // Replay the saved observations without counting this same reply a second time.
        turn.directive = evaluateOrchestratorDirective({
          lifecycleStatus: session.lifecycleStatus,
          mode: session.mode,
          publisherOwner: session.publisherOwner,
          publicationAttempted: this.getPublicationLedger(turn.handoffId).attempted,
          priorSameBlockerStreak: Math.max(0, session.sameBlockerStreak - 1),
          priorBlockerFingerprint: session.lastBlockerFingerprint,
          evidenceSourceRefs: session.envelope.priorEvidence.map((item) => item.sourceRef),
          reported: turn.reported,
          observed: turn.observed,
        }).directive;
      }
    }
    return turn;
  }
}
