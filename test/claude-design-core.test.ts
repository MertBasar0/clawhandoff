import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  normalizeDesignFiles,
  normalizeDesignPath,
  sameCanonicalPath,
} from "../src/claude-design-paths.js";
import {
  claudeExistingPeer,
  claudeListedAddress,
  claudeSenderPermissions,
  fenceClaudePregrant,
} from "../src/claude-design-session.js";
import {
  analyzeClaudeDesignTurn,
  PEER_PREFIX,
  PEER_SUFFIX,
  readClaudeExistingTurn,
} from "../src/claude-design-transcript.js";
import {
  checkClaudeSendInput,
  ClaudeSenderCheckError,
  ClaudeSenderOutput,
  senderStopSchema,
  writeFirstSenderStop,
} from "../src/claude-sender-stop.js";

const cliSessionId = randomUUID();
const desktopSessionId = `local_${randomUUID()}`;
const title = "Design Chat A";
const messageId = randomUUID();
const requestId = randomUUID();
const envelopeContent = `[clawhandoff-message:${requestId}]\nDesign brief`;
const targetFile = "E:\\delivery\\output.json";
const outputBytes = '{"ok":true}\n';

function peerRow(overrides: Record<string, unknown> = {}) {
  const turn = randomUUID();
  const body = (overrides.body as string | undefined) ?? envelopeContent;
  const msgId = (overrides.msgId as string | undefined) ?? messageId;
  const wrapped = `<cross-session-message from="sender#1" from-name="sender" from-mode="prompting">\n${body}\n</cross-session-message>`;
  return {
    turn,
    row: {
      type: "user",
      sessionId: (overrides.sessionId as string | undefined) ?? cliSessionId,
      uuid: randomUUID(),
      parentUuid: (overrides.parentUuid as string | null | undefined) ?? randomUUID(),
      isMeta: true,
      permissionMode: (overrides.permissionMode as string | undefined) ?? "default",
      turnPromptId: turn,
      origin: {
        kind: "peer",
        from: "sender#1",
        name: "sender",
        verifiedLocal: true,
        fromMode: "prompting",
        msg_id: msgId,
        body,
      },
      message: { content: PEER_PREFIX + wrapped + PEER_SUFFIX },
    },
  };
}

function legacyFixture() {
  const { turn, row: input } = peerRow();
  const readCall = {
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: input.uuid,
    turnPromptId: turn,
    message: {
      id: "msg_r",
      content: [{ type: "tool_use", name: "Read", id: "toolu_read_1", input: { file_path: "E:\\work\\brief.md" } }],
    },
  };
  const readResult = {
    type: "user",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: readCall.uuid,
    turnPromptId: turn,
    message: {
      content: [{ type: "tool_result", tool_use_id: "toolu_read_1", content: "Brief body", is_error: false }],
    },
  };
  const writeCall = {
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: readResult.uuid,
    turnPromptId: turn,
    message: {
      id: "msg_1",
      content: [{ type: "tool_use", name: "Write", id: "toolu_1", input: { file_path: targetFile, content: outputBytes } }],
    },
  };
  const writeResult = {
    type: "user",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: writeCall.uuid,
    turnPromptId: turn,
    message: {
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Written", is_error: false }],
    },
  };
  const answer = {
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: writeResult.uuid,
    turnPromptId: turn,
    message: { id: "msg_final", content: [{ type: "text", text: "Delivery ready" }] },
  };
  const end = {
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: answer.uuid,
    turnPromptId: turn,
    message: { id: "msg_final", stop_reason: "end_turn", content: [] },
  };
  const stop = {
    type: "system",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: end.uuid,
    turnPromptId: turn,
    subtype: "stop_hook_summary",
    hookErrors: [] as string[],
    preventedContinuation: false,
  };
  const rows = [input, readCall, readResult, writeCall, writeResult, answer, end, stop];
  const meta = { completedTurns: 8, lastAssistantUuid: end.uuid, lastAssistantCliSessionId: cliSessionId };
  return { rows, input, readCall, readResult, writeCall, writeResult, answer, end, stop, turn, meta };
}

test("readClaudeExistingTurn reconciles peer turn, exact Write digest, and returns verified same-turn Reads", () => {
  const f = legacyFixture();
  const res = readClaudeExistingTurn(f.rows, cliSessionId, envelopeContent, messageId, 7, f.meta, targetFile);
  assert.equal(res.state, "completed");
  assert.equal(res.providerMessageId, messageId);
  assert.equal(res.providerTurnId, f.turn);
  assert.equal(res.answer, "Delivery ready");
  assert.deepEqual(res.writes, [
    { path: targetFile, sha256: createHash("sha256").update(outputBytes).digest("hex") },
  ]);
  assert.deepEqual(res.reads, [
    {
      toolUseId: "toolu_read_1",
      filePath: "E:\\work\\brief.md",
      callRowUuid: f.readCall.uuid,
      resultRowUuid: f.readResult.uuid,
    },
  ]);
});

test("readClaudeExistingTurn waits for both Stop hook summary and Desktop completedTurns edge", () => {
  const f = legacyFixture();
  assert.equal(
    readClaudeExistingTurn(f.rows.slice(0, -1), cliSessionId, envelopeContent, messageId, 7, f.meta, targetFile).state,
    "pending",
  );
  assert.equal(
    readClaudeExistingTurn(f.rows, cliSessionId, envelopeContent, messageId, 7, { ...f.meta, completedTurns: 7 }, targetFile).state,
    "pending",
  );
  assert.throws(() =>
    readClaudeExistingTurn(f.rows, cliSessionId, envelopeContent, messageId, 7, { ...f.meta, completedTurns: 9 }, targetFile),
  );
});

test("readClaudeExistingTurn verifies parallel Read sibling batches and rejects tampered peer/branch rows", () => {
  const f = legacyFixture();
  const mkRead = (index: number, parent: string) => ({
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: parent,
    requestId: "req_parallel",
    apiBlockIndex: index,
    message: {
      id: "msg_parallel",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "Read", id: `read_${index}`, input: { file_path: `E:\\work\\src_${index}.png` } }],
    },
  });
  const mkRes = (r: ReturnType<typeof mkRead>) => ({
    type: "user",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: r.uuid,
    sourceToolAssistantUUID: r.uuid,
    promptId: f.turn,
    message: { content: [{ type: "tool_result", tool_use_id: r.message.content[0]!.id, is_error: false }] },
  });
  const r0 = mkRead(0, f.input.uuid);
  const r1 = mkRead(1, r0.uuid);
  const r2 = mkRead(2, r0.uuid);
  const res0 = mkRes(r0);
  const res1 = mkRes(r1);
  const res2 = mkRes(r2);
  f.writeCall.parentUuid = res2.uuid;
  const thinking = {
    ...f.answer,
    requestId: "req_end",
    apiBlockIndex: 0,
    message: { id: "msg_final", content: [{ type: "thinking" }], stop_reason: "end_turn" },
  };
  const text = {
    ...f.end,
    requestId: "req_end",
    apiBlockIndex: 1,
    message: { id: "msg_final", content: [{ type: "text", text: "Delivery ready" }], stop_reason: "end_turn" },
  };
  const rows = [f.input, r0, r1, r2, res0, res1, res2, f.writeCall, f.writeResult, thinking, text, f.stop];
  const checked: string[] = [];
  const out = readClaudeExistingTurn(rows, cliSessionId, envelopeContent, messageId, 7, f.meta, targetFile, (tool) => {
    checked.push(tool);
  });
  assert.deepEqual(checked, ["read_0", "read_1", "read_2", "toolu_1"]);
  assert.equal(out.reads?.length, 3);
  assert.throws(() => readClaudeExistingTurn(rows, cliSessionId, envelopeContent, messageId, 7, f.meta, targetFile));
});

test("claudeExistingPeer and claudeListedAddress enforce unique live interactive Desktop identity", () => {
  const peer = { name: title, sessionId: cliSessionId, pid: 301, startedAt: 200, kind: "interactive", status: "idle" };
  const listing = {
    listing: `${title} [abc123] · interactive · idle · Claude Desktop session`,
    sections: [{ kind: "sessions", total: 1, rows: [{ name: title, ref: "abc123", status: "idle", type: "interactive" }] }],
  };
  assert.deepEqual(claudeExistingPeer([peer], { title, cliSessionId }), peer);
  assert.equal(claudeListedAddress(listing, title), `${title} [abc123]`);
  assert.throws(() => claudeExistingPeer([peer, { ...peer, name: "other", sessionId: randomUUID() }], { title, cliSessionId }));
  assert.throws(() => claudeExistingPeer([{ ...peer, kind: "subagent" }], { title, cliSessionId }));
  assert.throws(() => claudeListedAddress({ ...listing, sections: [...listing.sections, ...listing.sections] }, title));
  assert.throws(() => claudeListedAddress({ ...listing, listing: listing.listing.replace("Desktop", "CLI") }, title));
  assert.deepEqual(claudeSenderPermissions(), ["--permission-mode", "default", "--permission-prompts", "none"]);
});

test("checkClaudeSendInput accepts exact full Unicode payload and deterministic 50-char preview, rejecting tampering", () => {
  const body = "ğüŞ 😉 e\u0301 ".repeat(19);
  const preview = Array.from(body).slice(0, 49).join("") + "…";
  const summary = "Clawhandoff req-1";
  const address = "A [a1b2c3]";
  const base = {
    to: address,
    recipient: address,
    recipient_kind: "name",
    type: "message",
    content: body,
    message: body,
    summary,
    notify_when_idle: true,
  };
  checkClaudeSendInput(base, body, summary, address);
  checkClaudeSendInput({ ...base, content: preview }, body, summary, address);
  assert.throws(() => checkClaudeSendInput({ ...base, content: preview.slice(0, -1) }, body, summary, address), /legacy_content_mismatch/);
  assert.throws(() => checkClaudeSendInput({ ...base, message: preview }, body, summary, address), /message_mismatch/);
  assert.throws(() => checkClaudeSendInput({ ...base, recipient: "B [b1b2b3]" }, body, summary, address), /wrong_recipient/);
  assert.throws(() => checkClaudeSendInput({ ...base, summary: "wrong" }, body, summary, address), /summary_mismatch/);
  assert.throws(() => checkClaudeSendInput({ ...base, extra: true }, body, summary, address), /invalid_send_fields/);
});

test("ClaudeSenderOutput distinguishes explicit SendMessage rejection, provider timeout, and structured errors without leaking secrets", () => {
  const secret = "PRIVATE-SENTINEL-ğüşi";
  const sender = randomUUID();
  const row = (body: object) => JSON.stringify({ session_id: sender, ...body });
  const init = row({ type: "system", subtype: "init", tools: ["SendMessage", "ListAgents"] });
  const use = row({ type: "assistant", message: { content: [{ type: "tool_use", name: "SendMessage", id: "toolu_1" }] } });

  // Explicit recipient rejection
  const sReject = new ClaudeSenderOutput(sender);
  sReject.accept(init, () => {});
  sReject.accept(use, () => {});
  assert.throws(
    () =>
      sReject.accept(
        row({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: secret }] },
          tool_use_result: { success: false, error_code: "recipient_refused" },
        }),
        () => {},
      ),
    (e) => e instanceof ClaudeSenderCheckError && e.reason === "provider_rejected_send",
  );

  // Explicit provider timeout
  const sTimeout = new ClaudeSenderOutput(sender);
  sTimeout.accept(init, () => {});
  sTimeout.accept(use, () => {});
  assert.throws(
    () =>
      sTimeout.accept(
        row({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: secret }] },
          tool_use_result: { success: false, error_code: "request_timeout" },
        }),
        () => {},
      ),
    (e) => e instanceof ClaudeSenderCheckError && e.reason === "provider_send_timeout",
  );

  // First stop writer stays atomic and privacy-preserving
  const dir = mkdtempSync(join(tmpdir(), "clawhandoff-stop-"));
  try {
    const stopPath = join(dir, "stop.json");
    writeFirstSenderStop(stopPath, { version: 1, lastStage: "target_verified", reason: "wrong_recipient" });
    writeFirstSenderStop(stopPath, { version: 1, lastStage: "initialized", reason: "process_exited" });
    const parsed = senderStopSchema.parse(JSON.parse(readFileSync(stopPath, "utf8")));
    assert.deepEqual(parsed, { version: 1, lastStage: "target_verified", reason: "wrong_recipient" });
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fenceClaudePregrant exclusively seals unsent requests and never overwrites a grant or receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "clawhandoff-fence-"));
  try {
    const f = { grant: join(dir, "grant.json"), used: join(dir, "used.json"), sent: join(dir, "sent.json") };
    const claim = { fingerprint: "a".repeat(64), senderId: randomUUID(), coordinator: { pid: 100, birth: "200" }, deadline: 400 };
    assert.equal(fenceClaudePregrant(f, claim, { state: "process-inventory", coordinator: "same", sender: "absent", checkedAt: 399 }), false);
    assert.equal(fenceClaudePregrant(f, claim, { state: "observed-close", code: 1 }), true);
    assert.throws(() => writeFileSync(f.grant, '{"decision":"grant"}', { flag: "wx" }));
    rmSync(f.grant);
    writeFileSync(f.grant, JSON.stringify({ decision: "grant", fingerprint: claim.fingerprint, useId: "tool_1" }));
    assert.equal(fenceClaudePregrant(f, claim, { state: "observed-close", code: 1 }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows path normalization matches slashes, drive case, relative cwd, file URLs, and rejects same basename in different directory", () => {
  const root = "E:\\design-project";
  assert.equal(sameCanonicalPath("e:/design-project/brief.md", "E:\\design-project\\brief.md", root), true);
  assert.equal(sameCanonicalPath("brief.md", "E:\\design-project\\brief.md", root), true);
  assert.equal(sameCanonicalPath(".\\sub\\hud-1.png", "E:\\design-project\\sub\\hud-1.png", root), true);
  assert.equal(sameCanonicalPath("//e/design-project/sub/hud-1.png", "E:\\design-project\\sub\\hud-1.png", root), true);
  assert.equal(sameCanonicalPath("file:///E:/design-project/preview/hud.html", "E:\\design-project\\preview\\hud.html", root), true);
  assert.equal(sameCanonicalPath("E:\\other-folder\\hud-1.png", "E:\\design-project\\sub\\hud-1.png", root), false);
  const norm = normalizeDesignPath("preview/hud.html", root);
  assert.equal(norm.canonicalPath, "E:\\design-project\\preview\\hud.html");
});

test("analyzeClaudeDesignTurn distinguishes HTML source read vs rendered view and enforces concrete design-start evidence", () => {
  const root = "E:\\design-project";
  const tracked = normalizeDesignFiles(
    [
      { path: "E:\\design-project\\brief.md", kind: "brief" },
      { path: "E:\\design-project\\preview\\hud.html", kind: "html" },
      { path: "E:\\design-project\\designs\\design-1.png", kind: "image" },
    ],
    root,
  );

  // Case 1: HTML opened ONLY with Read + plain ack reply => html_source_read (htmlRendered=false), designStarted=false!
  const p1 = peerRow();
  const rHtml = {
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: p1.row.uuid,
    turnPromptId: p1.turn,
    message: { id: "m1", content: [{ type: "tool_use", name: "Read", id: "toolu_html", input: { file_path: "preview/hud.html" } }] },
  };
  const rHtmlRes = {
    type: "user",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: rHtml.uuid,
    turnPromptId: p1.turn,
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_html", content: "<html>...</html>", is_error: false }] },
  };
  const ackAns = {
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: rHtmlRes.uuid,
    turnPromptId: p1.turn,
    message: { id: "m2", stop_reason: "end_turn", content: [{ type: "text", text: "Aldım, dosyaları okudum, tasarıma başlıyorum." }] },
  };
  const stop1 = {
    type: "system",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: ackAns.uuid,
    turnPromptId: p1.turn,
    subtype: "stop_hook_summary",
    hookErrors: [],
    preventedContinuation: false,
  };
  const out1 = analyzeClaudeDesignTurn({
    lines: [p1.row, rHtml, rHtmlRes, ackAns, stop1],
    cliSessionId,
    desktopSessionId,
    expectedEnvelope: envelopeContent,
    expectedMessageId: messageId,
    workspaceRoot: root,
    trackedFiles: tracked,
    completedTurnsBefore: 2,
    metadataAfter: { completedTurns: 3, lastAssistantUuid: ackAns.uuid, lastAssistantCliSessionId: cliSessionId },
  });
  assert.equal(out1.turnClosed, true);
  assert.equal(out1.filesOpened.verifiedCount, 1);
  const htmlEntry1 = out1.filesOpened.files.find((f) => f.kind === "html")!;
  assert.equal(htmlEntry1.status, "verified");
  assert.equal(htmlEntry1.accessKind, "html_source_read");
  assert.equal(htmlEntry1.htmlRendered, false);
  assert.equal(out1.designStarted.observed, false);

  // Case 2: Browser navigate tool renders HTML + concrete Turkish design decision => html_rendered_view + designStarted=true!
  const navCall = {
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: rHtmlRes.uuid,
    turnPromptId: p1.turn,
    message: {
      id: "m_nav",
      content: [{ type: "tool_use", name: "mcp__chrome-devtools__navigate_page", id: "toolu_nav", input: { url: "file:///E:/design-project/preview/hud.html" } }],
    },
  };
  const navRes = {
    type: "user",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: navCall.uuid,
    turnPromptId: p1.turn,
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_nav", content: "Rendered", is_error: false }] },
  };
  const decAns = {
    type: "assistant",
    sessionId: cliSessionId,
    uuid: randomUUID(),
    parentUuid: navRes.uuid,
    turnPromptId: p1.turn,
    message: {
      id: "m_dec",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Tasarım kararı: PR sayacını üst durum çubuğundan sol kenar çubuğuna taşıyoruz ve ikincil filtreleri açılır çekmeceye alıyoruz." }],
    },
  };
  const stop2 = {
    ...stop1,
    uuid: randomUUID(),
    parentUuid: decAns.uuid,
  };
  const out2 = analyzeClaudeDesignTurn({
    lines: [p1.row, rHtml, rHtmlRes, navCall, navRes, decAns, stop2],
    cliSessionId,
    desktopSessionId,
    expectedEnvelope: envelopeContent,
    expectedMessageId: messageId,
    workspaceRoot: root,
    trackedFiles: tracked,
    completedTurnsBefore: 2,
    metadataAfter: { completedTurns: 3, lastAssistantUuid: decAns.uuid, lastAssistantCliSessionId: cliSessionId },
  });
  const htmlEntry2 = out2.filesOpened.files.find((f) => f.kind === "html")!;
  assert.equal(htmlEntry2.accessKind, "html_rendered_view");
  assert.equal(htmlEntry2.htmlRendered, true);
  assert.equal(htmlEntry2.sourceReadToolUseId, "toolu_html");
  assert.equal(htmlEntry2.renderedToolUseId, "toolu_nav");
  assert.equal(out2.designStarted.observed, true);
  assert.equal(out2.designStarted.basis, "design_decision");
  assert.equal(out2.designStarted.rowUuid, decAns.uuid);
  assert.match(out2.designStarted.excerpt!, /sol kenar çubuğuna/);
});

test("real --sender-hook subprocess validates Unicode payload + preview, rejects tampering, and never leaks secrets", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { realpathSync } = await import("node:fs");
  const hookBinary = fileURLToPath(new URL("../src/claude-design-session.js", import.meta.url));
  const secret = "PRIVATE-SENTINEL-ğüşi";

  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "clawhandoff-hook-sec-")));
  try {
    const senderId = randomUUID();
    const sessId = `local_${randomUUID()}`;
    const cliId = randomUUID();
    const reqId = randomUUID();
    const handoffId = "hoff_hook_sec";
    const turnId = "turn_hook_sec";
    const chatTitle = secret;
    const address = `${chatTitle} [aa12bc]`;
    const promptText = `${secret} `.repeat(12);
    const body = `[clawhandoff-message:${reqId}]\n${promptText}`;
    const preview = Array.from(body).slice(0, 49).join("") + "…";
    const summary = `Clawhandoff ${reqId}`;
    const target = {
      targetId: "claude-design",
      executable: join(dir, "never-start"),
      sessionDirectory: dir,
      transcriptDirectories: [dir],
      allowedSessionIds: [sessId],
    };
    const req = {
      requestId: reqId,
      handoffId,
      turnId,
      turnNumber: 1,
      desktopSessionId: sessId,
      cliSessionId: cliId,
      title: chatTitle,
      expectedCwd: dir,
      parentSessionId: null,
      rootSessionId: sessId,
      promptText,
      workspaceRoot: dir,
      files: [],
      controlDirectory: dir,
      metadataFile: join(dir, `${sessId}.json`),
      transcriptFile: join(dir, `${cliId}.jsonl`),
    };
    const fp = createHash("sha256")
      .update(
        JSON.stringify([
          target.targetId,
          target.executable,
          [],
          null,
          req.requestId,
          req.handoffId,
          req.turnId,
          req.desktopSessionId,
          req.cliSessionId,
          req.title,
          normalizeDesignPath(req.expectedCwd).matchKey,
          req.parentSessionId,
          req.rootSessionId,
          req.promptText,
          [],
        ]),
      )
      .digest("hex");
    const prefix = join(
      dir,
      "claude-design-" + createHash("sha256").update(JSON.stringify([cliId, handoffId, turnId])).digest("hex"),
    );
    const now = Date.now();
    writeFileSync(
      prefix + ".json",
      JSON.stringify({
        version: 1,
        target,
        req,
        fingerprint: fp,
        senderId,
        start: now,
        deadline: now + 60_000,
        coordinator: { pid: process.pid, birth: null },
        receiver: { pid: 100, startedAt: 1, birth: null, completedTurns: 0, permissionMode: "default", inboundPolicy: "unset" },
        baseline: { size: 0, digest: createHash("sha256").update("").digest("hex"), identity: "1/1" },
      }),
    );
    writeFileSync(prefix + ".list.json", JSON.stringify({ address, at: now }));
    writeFileSync(
      prefix + ".grant.json",
      JSON.stringify({ decision: "refused", fingerprint: fp, senderId, proof: { state: "observed-close", code: 0 } }),
    );

    const runHook = (toolInput: Record<string, unknown>) => {
      const child = spawnSync(process.execPath, [hookBinary, "--sender-hook", prefix + ".json"], {
        input: JSON.stringify({
          session_id: senderId,
          cwd: dir,
          permission_mode: "default",
          hook_event_name: "PreToolUse",
          tool_name: "SendMessage",
          tool_input: toolInput,
          tool_use_id: "toolu_hook_1",
        }),
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, 2);
      assert(!child.stdout.includes(secret) && !child.stderr.includes(secret));
      return senderStopSchema.parse(JSON.parse(readFileSync(prefix + ".sender-stop.json", "utf8")));
    };

    const badContent = runHook({
      to: address,
      recipient: address,
      recipient_kind: "name",
      type: "message",
      content: `wrong ${secret}`,
      message: body,
      summary,
      notify_when_idle: true,
    });
    assert.deepEqual(badContent, { version: 1, lastStage: "target_verified", reason: "legacy_content_mismatch" });

    // Remove stop file and verify valid deterministic preview reaches intent_recorded -> invalid_grant!
    rmSync(prefix + ".sender-stop.json");
    const validPreview = runHook({
      to: address,
      recipient: address,
      recipient_kind: "name",
      type: "message",
      content: preview,
      message: body,
      summary,
      notify_when_idle: true,
    });
    assert.deepEqual(validPreview, { version: 1, lastStage: "intent_recorded", reason: "invalid_grant" });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
