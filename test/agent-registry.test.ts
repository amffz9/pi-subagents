import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentRegistry, MessageQueue } from "../src/agent-registry.ts";

function queueInput(body: string) {
 return { workflowId: "workflow", sourceKind: "agent_run", sourceId: "run", destinationKind: "supervisor", destinationId: "supervisor", kind: "question" as const, replyTo: null, body };
}

test("registry records lifecycle, redacts transcripts, and pages entries", () => {
 const registry = new AgentRegistry(":memory:", "session");
 registry.createWorkflow("workflow", "single", "test");
 const run = registry.createRun("workflow", 0);
 registry.updateRunState(run, "running", { activity: "spawned", pid: 42 });
 registry.appendTranscriptEntry(run, "assistant", "authorization: secret-value\nhello");
 assert.equal(registry.listRuns("workflow")[0].state, "running");
 const page = registry.transcript(run);
 assert.match((page[0] as any).content, /\[redacted\]/);
 assert.doesNotMatch((page[0] as any).content, /secret-value/);
 registry.close();
});

test("registry redacts and bounds all persisted diagnostic text and rejects illegal states", () => {
 const registry = new AgentRegistry(":memory:", "session");
 registry.createWorkflow("workflow", "single", "password: workflow-secret");
 const run = registry.createRun("workflow", 0);
 registry.updateRunState(run, "completed"); // queued -> completed is illegal
 assert.equal(registry.listRuns("workflow")[0].state, "queued");
 registry.updateRunState(run, "running", { progress: `token: top-secret ${"x".repeat(20_000)}` });
 registry.appendRunEvent(run, "status", "authorization: event-secret", { error: "password=detail-secret" });
 const row = registry.db.prepare("SELECT description FROM workflows WHERE id='workflow'").get() as { description: string };
 const event = registry.db.prepare("SELECT summary,details_json FROM run_events WHERE agent_run_id=?").get(run) as { summary: string; details_json: string };
 const progress = registry.listRuns("workflow")[0].progressSummary!;
 for (const text of [row.description, event.summary, event.details_json, progress]) {
  assert.doesNotMatch(text, /(?:workflow-secret|event-secret|detail-secret|top-secret)/);
 }
 assert.ok(Buffer.byteLength(progress) <= 8192);
 registry.close();
});

test("message claims expire and delivery/acknowledgement have explicit transitions", () => {
 const registry = new AgentRegistry(":memory:", "session");
 registry.createWorkflow("workflow", "single", "test");
 const queue = new MessageQueue(registry);
 queue.enqueue({ ...queueInput("question"), id: "question" });
 const firstClaim = queue.claimFor("supervisor", "supervisor");
 assert.equal(firstClaim.length, 1);
 assert.equal(firstClaim[0].state, "claimed");
 assert.equal(firstClaim[0].sourceKind, "agent_run");
 assert.equal(firstClaim[0].destinationKind, "supervisor");
 const listed = queue.list("workflow")[0];
 assert.equal(listed.state, "claimed");
 assert.equal(listed.workflowId, "workflow");
 assert.equal(listed.sourceKind, "agent_run");
 assert.equal(listed.destinationKind, "supervisor");
 assert.equal(queue.claimFor("supervisor", "supervisor", 1, -1).length, 1);
 assert.equal(queue.markDelivered("question"), true);
 assert.equal(queue.acknowledge("question"), true);
 assert.equal(queue.list("workflow")[0].state, "acknowledged");
 registry.close();
});

test("on-disk registries and SQLite sidecars are owner-only", () => {
 const dir = mkdtempSync(join(tmpdir(), "registry-test-"));
 const file = join(dir, "session", "registry.sqlite");
 const registry = new AgentRegistry(file, "session");
 registry.createWorkflow("workflow", "single", "test");
 for (const suffix of ["", "-wal", "-shm"]) {
  const mode = statSync(`${file}${suffix}`).mode & 0o777;
  assert.equal(mode & 0o077, 0, `${suffix || "database"} is not private`);
 }
 assert.equal(statSync(join(dir, "session")).mode & 0o077, 0);
 registry.close();
 rmSync(dir, { recursive: true, force: true });
});

test("startup reconciliation marks stale non-terminal registry runs interrupted", () => {
 const dir = mkdtempSync(join(tmpdir(), "registry-recovery-"));
 const file = join(dir, "registry.sqlite");
 let registry = new AgentRegistry(file, "session");
 registry.createWorkflow("workflow", "single", "test");
 const run = registry.createRun("workflow", 0);
 registry.updateRunState(run, "running");
 registry.close();
 registry = new AgentRegistry(file, "session");
 registry.reconcileInterruptedRuns();
 assert.equal(registry.listRuns("workflow")[0].state, "interrupted");
 registry.close();
 rmSync(dir, { recursive: true, force: true });
});

test("message replies are atomic and first answer wins", () => {
 const registry = new AgentRegistry(":memory:", "session");
 registry.createWorkflow("workflow", "single", "test");
 const queue = new MessageQueue(registry);
 queue.enqueue({ ...queueInput("need decision"), id: "question" });
 const claimed = queue.claimFor("supervisor", "supervisor");
 assert.equal(claimed.length, 1);
 assert.equal(queue.reply("question", { ...queueInput("yes"), sourceKind: "supervisor", sourceId: "supervisor", destinationKind: "agent_run", destinationId: "run", kind: "answer" }), true);
 assert.equal(queue.reply("question", { ...queueInput("no"), sourceKind: "supervisor", sourceId: "supervisor", destinationKind: "agent_run", destinationId: "run", kind: "answer" }), false);
 assert.equal(queue.list("workflow").filter((message) => message.kind === "answer").length, 1);
 registry.close();
});
