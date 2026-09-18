/** SQLite-backed, session-private registry for supplementary subagent observability. */
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { AgentConfig, AgentDiagnostic } from "./agents.ts";

export type RunState = "queued" | "starting" | "running" | "waiting" | "pausing" | "paused" | "stopping" | "completed" | "failed" | "cancelled" | "interrupted";
export type MessageState = "queued" | "claimed" | "delivered" | "acknowledged" | "addressed" | "cancelled" | "failed";
export type MessageKind = "question" | "answer" | "instruction" | "steer" | "pause" | "resume" | "stop" | "reminder" | "status";
export interface RegistryRun { id: string; workflowId: string; agentId: string | null; workerIndex: number; attempt: number; executionMode: "oneshot" | "rpc"; state: RunState; currentActivity: string | null; progressSummary: string | null; pid: number | null; updatedAt: number; }
export interface RegistryMessage { id: string; sessionId: string; workflowId: string | null; sourceKind: string; sourceId: string; destinationKind: string; destinationId: string; kind: MessageKind; replyTo: string | null; body: string; bodyTruncated: boolean; state: MessageState; createdAt: number; }

type MessageRow = {
 id: string; session_id: string; workflow_id: string | null; source_kind: string; source_id: string;
 destination_kind: string; destination_id: string; kind: MessageKind; reply_to: string | null;
 body: string; body_truncated: number; state: MessageState; created_at: number;
};
const mapMessage = (row: MessageRow): RegistryMessage => ({
 id: row.id, sessionId: row.session_id, workflowId: row.workflow_id, sourceKind: row.source_kind,
 sourceId: row.source_id, destinationKind: row.destination_kind, destinationId: row.destination_id,
 kind: row.kind, replyTo: row.reply_to, body: row.body, bodyTruncated: Boolean(row.body_truncated),
 state: row.state, createdAt: row.created_at,
});

const now = () => Date.now();
const idForAgent = (agent: AgentConfig) => createHash("sha256").update(`${agent.source}\0${resolve(agent.filePath)}`).digest("hex");
const SECRET = /["']?(?:api[_-]?key|authorization|token|password|secret|credential)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}]+(?:[ \t]+[^\s,;}]+)?)/gi;
const BEARER = /\bbearer\s+[A-Za-z0-9._~+\/-]+=*/gi;
const redact = (text: string) => text.replace(SECRET, "[redacted]").replace(BEARER, "Bearer [redacted]");
const cap = (input: string, bytes = 64 * 1024) => {
 const text = redact(input);
 if (Buffer.byteLength(text) <= bytes) return { text, truncated: false };
 let out = Buffer.from(text).subarray(0, Math.max(0, bytes - 16)).toString("utf8");
 while (Buffer.byteLength(out) > bytes - 16) out = out.slice(0, -1);
 return { text: `${out}\n…[truncated]`, truncated: true };
};
const clean = (value: unknown, bytes?: number) => cap(String(value ?? ""), bytes).text;
const cleanJson = (value: unknown, bytes = 16 * 1024) => {
 const visit = (v: unknown): unknown => Array.isArray(v) ? v.map(visit) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [clean(k, 256), visit(x)])) : typeof v === "string" ? clean(v, bytes) : v;
 const encoded = JSON.stringify(visit(value ?? []));
 if (Buffer.byteLength(encoded) <= bytes) return encoded;
 return JSON.stringify({ truncated: true, preview: cap(encoded, Math.max(128, bytes - 64)).text });
};
const BUSY_RETRIES = 4;
const sleep = (milliseconds: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

/** SQL is isolated here. Registry failures intentionally degrade observability, never execution. */
export class AgentRegistry {
 readonly db: DatabaseSync;
 readonly sessionId: string;
 private readonly file?: string;
 constructor(file: string, sessionId: string = randomUUID(), parentPiSessionId?: string) {
  if (!sessionId || sessionId.length > 512) throw new Error("invalid registry session id");
  if (file !== ":memory:") {
   if (!isAbsolute(file)) throw new Error("registry path must be absolute");
   const target = resolve(file); const parent = dirname(target);
   mkdirSync(parent, { recursive: true, mode: 0o700 });
   if (lstatSync(parent).isSymbolicLink() || (existsSync(target) && lstatSync(target).isSymbolicLink())) throw new Error("registry path must not be a symlink");
   chmodSync(parent, 0o700); this.file = target;
  }
  this.db = new DatabaseSync(file === ":memory:" ? file : this.file!, { enableForeignKeyConstraints: true });
  this.retry(() => this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON;"));
  this.migrate(); this.sessionId = sessionId;
  this.safe(() => this.db.prepare("INSERT OR IGNORE INTO sessions(id,parent_pi_session_id,state,created_at,updated_at) VALUES(?,?, 'active',?,?)").run(sessionId, parentPiSessionId ?? null, now(), now()));
 }
 private retry<T>(fn: () => T): T { let error: unknown; for (let i = 0; i <= BUSY_RETRIES; i++) { try { const value = fn(); this.permissions(); return value; } catch (e) { error = e; if (!/SQLITE_BUSY|SQLITE_LOCKED/i.test(String(e)) || i === BUSY_RETRIES) throw e; sleep(10 * (i + 1)); } } throw error; }
 private safe<T>(fn: () => T, fallback?: T): T | undefined { try { return this.retry(fn); } catch { return fallback; } }
 private permissions() { if (!this.file) return; for (const suffix of ["", "-wal", "-shm"]) try { if (existsSync(`${this.file}${suffix}`)) chmodSync(`${this.file}${suffix}`, 0o600); } catch {} }
 private migrate() {
  this.safe(() => this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);"));
  const applied = new Set((this.safe(() => this.db.prepare("SELECT version FROM schema_migrations").all(), []) as { version: number }[]).map((r) => r.version));
  const migrations: Record<number, string> = {
   1: `CREATE TABLE sessions(id TEXT PRIMARY KEY,parent_pi_session_id TEXT,state TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,closed_at INTEGER);
CREATE TABLE agents(id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL,scope TEXT NOT NULL,definition_path TEXT NOT NULL,definition_fingerprint TEXT NOT NULL,provider TEXT,model TEXT,effort TEXT,tools_json TEXT NOT NULL,capabilities_json TEXT NOT NULL,diagnostics_json TEXT NOT NULL,first_seen_at INTEGER NOT NULL,last_seen_at INTEGER NOT NULL,UNIQUE(scope,definition_path));
CREATE TABLE workflows(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id),mode TEXT NOT NULL,completion_policy TEXT,description TEXT,state TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,completed_at INTEGER,error_summary TEXT);
CREATE TABLE agent_runs(id TEXT PRIMARY KEY,workflow_id TEXT NOT NULL REFERENCES workflows(id),agent_id TEXT REFERENCES agents(id),worker_index INTEGER NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,execution_mode TEXT NOT NULL,state TEXT NOT NULL,current_activity TEXT,progress_summary TEXT,pid INTEGER,started_at INTEGER,updated_at INTEGER NOT NULL,settled_at INTEGER,exited_at INTEGER,failure_kind TEXT,failure_message TEXT,UNIQUE(workflow_id,worker_index,attempt));
CREATE TABLE messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id),workflow_id TEXT REFERENCES workflows(id),source_kind TEXT NOT NULL,source_id TEXT NOT NULL,destination_kind TEXT NOT NULL,destination_id TEXT NOT NULL,kind TEXT NOT NULL,reply_to TEXT REFERENCES messages(id),dedupe_key TEXT,body TEXT NOT NULL,body_truncated INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,created_at INTEGER NOT NULL,claimed_at INTEGER,delivered_at INTEGER,acknowledged_at INTEGER,addressed_at INTEGER,failure_message TEXT,UNIQUE(session_id,dedupe_key));
CREATE TABLE run_events(id INTEGER PRIMARY KEY,agent_run_id TEXT NOT NULL REFERENCES agent_runs(id),sequence INTEGER NOT NULL,kind TEXT NOT NULL,summary TEXT NOT NULL,details_json TEXT,created_at INTEGER NOT NULL,UNIQUE(agent_run_id,sequence));
CREATE TABLE transcript_entries(id INTEGER PRIMARY KEY,agent_run_id TEXT NOT NULL REFERENCES agent_runs(id),sequence INTEGER NOT NULL,role TEXT NOT NULL,content_redacted TEXT NOT NULL,content_bytes INTEGER NOT NULL,truncated INTEGER NOT NULL,created_at INTEGER NOT NULL,UNIQUE(agent_run_id,sequence));`,
   2: `CREATE TABLE sequence_counters(scope TEXT PRIMARY KEY, next_sequence INTEGER NOT NULL);
CREATE INDEX messages_destination_state ON messages(destination_kind,destination_id,state,created_at);
CREATE INDEX messages_claimed_at ON messages(state,claimed_at);
CREATE INDEX agent_runs_workflow ON agent_runs(workflow_id,updated_at);`,
   3: `ALTER TABLE agent_runs ADD COLUMN child_session_marker TEXT;
ALTER TABLE agent_runs ADD COLUMN selected_provider TEXT;
ALTER TABLE agent_runs ADD COLUMN selected_model TEXT;
ALTER TABLE agent_runs ADD COLUMN selected_effort TEXT;
CREATE TABLE turns(id TEXT PRIMARY KEY,agent_run_id TEXT NOT NULL REFERENCES agent_runs(id),ordinal INTEGER NOT NULL,request_id TEXT,state TEXT NOT NULL,prompt_summary TEXT,response_summary TEXT,started_at INTEGER,completed_at INTEGER,UNIQUE(agent_run_id,ordinal));`
  };
  for (const version of [1, 2, 3]) if (!applied.has(version)) this.safe(() => { this.db.exec("BEGIN IMMEDIATE"); try { this.db.exec(migrations[version]); this.db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(?,?)").run(version, now()); this.db.exec("COMMIT"); } catch (e) { try { this.db.exec("ROLLBACK"); } catch {} throw e; } });
 }
 registerDiscoveredAgents(agents: AgentConfig[], diagnostics: AgentDiagnostic[] = []) { this.safe(() => { const t = now(); const stmt = this.db.prepare("INSERT INTO agents(id,name,description,scope,definition_path,definition_fingerprint,model,effort,tools_json,capabilities_json,diagnostics_json,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,definition_fingerprint=excluded.definition_fingerprint,model=excluded.model,effort=excluded.effort,tools_json=excluded.tools_json,capabilities_json=excluded.capabilities_json,diagnostics_json=excluded.diagnostics_json,last_seen_at=excluded.last_seen_at"); for (const a of agents) stmt.run(idForAgent(a),clean(a.name,1024),clean(a.description,8192),clean(a.source,128),resolve(a.filePath),createHash("sha256").update(a.systemPrompt).digest("hex"),a.model ? clean(a.model,1024) : null,a.effort ? clean(a.effort,1024) : null,cleanJson(a.tools),cleanJson(a.tools ?? []),cleanJson(diagnostics.filter(d => d.filePath === a.filePath)),t,t); }); }
 createWorkflow(id: string, mode: string, description: string, completionPolicy?: string) { this.safe(() => { const t=now(); this.db.prepare("INSERT OR IGNORE INTO workflows(id,session_id,mode,completion_policy,description,state,created_at,updated_at) VALUES(?,?,?,?,?,'running',?,?)").run(id,this.sessionId,clean(mode,128),completionPolicy ? clean(completionPolicy,128) : null,clean(description,8192),t,t); }); }
 createRun(workflowId: string, workerIndex: number, agent?: AgentConfig, executionMode: "oneshot" | "rpc" = "oneshot") { const id=`${workflowId}:${workerIndex}:0`; this.safe(() => this.db.prepare("INSERT OR IGNORE INTO agent_runs(id,workflow_id,agent_id,worker_index,attempt,execution_mode,state,updated_at) VALUES(?,?,?,?,0,?,'queued',?)").run(id,workflowId,agent ? idForAgent(agent) : null,workerIndex,executionMode,now())); return id; }
 updateRunState(id: string, state: RunState, fields: { activity?: string; progress?: string; pid?: number; failure?: string } = {}) { const legal: Record<RunState, RunState[]> = { queued:["starting","running","cancelled","interrupted"], starting:["running","failed","cancelled","interrupted"], running:["waiting","stopping","completed","failed","cancelled","interrupted"], waiting:["running","stopping","failed","cancelled","interrupted"], pausing:[], paused:[], stopping:["cancelled","failed","completed","interrupted"], completed:[], failed:[], cancelled:[], interrupted:[] }; this.safe(() => { const old=this.db.prepare("SELECT state FROM agent_runs WHERE id=?").get(id) as {state:RunState}|undefined; if (!old || (old.state !== state && !legal[old.state].includes(state))) return; const t=now(); this.db.prepare("UPDATE agent_runs SET state=?,current_activity=COALESCE(?,current_activity),progress_summary=COALESCE(?,progress_summary),pid=COALESCE(?,pid),failure_message=COALESCE(?,failure_message),started_at=CASE WHEN ?='running' THEN COALESCE(started_at,?) ELSE started_at END,settled_at=CASE WHEN ? IN ('completed','failed','cancelled','interrupted') THEN ? ELSE settled_at END,updated_at=? WHERE id=?").run(state,fields.activity === undefined ? null : clean(fields.activity,4096),fields.progress === undefined ? null : clean(fields.progress,8192),fields.pid ?? null,fields.failure === undefined ? null : clean(fields.failure,8192),state,t,state,t,t,id); }); }
 finishWorkflow(id:string,state:"completed"|"failed"|"cancelled"|"interrupted", error?:string) { this.safe(() => { const t=now(); this.db.prepare("UPDATE workflows SET state=?,error_summary=?,updated_at=?,completed_at=? WHERE id=?").run(state,error === undefined ? null : clean(error,8192),t,t,id); }); }
 /** Recovery metadata only: execution/process leases remain authoritative. */
 reconcileInterruptedRuns(reason = "Interrupted when the previous session ended.") { this.safe(() => { this.db.exec("BEGIN IMMEDIATE"); try { const t=now(); this.db.prepare("UPDATE agent_runs SET state='interrupted',failure_message=?,settled_at=?,updated_at=? WHERE workflow_id IN (SELECT id FROM workflows WHERE session_id=?) AND state NOT IN ('completed','failed','cancelled','interrupted')").run(clean(reason,8192),t,t,this.sessionId); this.db.prepare("UPDATE workflows SET state='interrupted',error_summary=COALESCE(error_summary,?),completed_at=?,updated_at=? WHERE session_id=? AND state NOT IN ('completed','failed','cancelled','interrupted')").run(clean(reason,8192),t,t,this.sessionId); this.db.exec("COMMIT"); } catch(e) { try { this.db.exec("ROLLBACK"); } catch {} throw e; } }); }
 appendRunEvent(runId:string,kind:string,summary:string,details?:unknown) { this.safe(() => { this.db.exec("BEGIN IMMEDIATE"); try { const scope=`event:${runId}`; this.db.prepare("INSERT INTO sequence_counters(scope,next_sequence) VALUES(?,2) ON CONFLICT(scope) DO UPDATE SET next_sequence=next_sequence+1").run(scope); const seq=(this.db.prepare("SELECT next_sequence-1 AS n FROM sequence_counters WHERE scope=?").get(scope) as {n:number}).n; this.db.prepare("INSERT INTO run_events(agent_run_id,sequence,kind,summary,details_json,created_at) VALUES(?,?,?,?,?,?)").run(runId,seq,clean(kind,256),clean(summary,4096),details===undefined?null:cleanJson(details),now()); this.db.exec("COMMIT"); } catch(e) { try { this.db.exec("ROLLBACK"); } catch {} throw e; } }); }
 appendTranscriptEntry(runId:string,role:"user"|"assistant"|"tool_result"|"system_event",content:string) { const v=cap(content,32*1024); this.safe(() => { this.db.exec("BEGIN IMMEDIATE"); try { const scope=`transcript:${runId}`; this.db.prepare("INSERT INTO sequence_counters(scope,next_sequence) VALUES(?,2) ON CONFLICT(scope) DO UPDATE SET next_sequence=next_sequence+1").run(scope); const seq=(this.db.prepare("SELECT next_sequence-1 AS n FROM sequence_counters WHERE scope=?").get(scope) as {n:number}).n; this.db.prepare("INSERT INTO transcript_entries(agent_run_id,sequence,role,content_redacted,content_bytes,truncated,created_at) VALUES(?,?,?,?,?,?,?)").run(runId,seq,role,v.text,Buffer.byteLength(v.text),Number(v.truncated),now()); this.db.exec("COMMIT"); } catch(e) { try { this.db.exec("ROLLBACK"); } catch {} throw e; } }); }
 listAgents() { return this.safe(() => this.db.prepare("SELECT id,name,description,scope,definition_path,model,effort,last_seen_at AS lastSeenAt FROM agents ORDER BY name").all(), []) ?? []; }
 listRuns(workflowId?:string): RegistryRun[] { return (this.safe(() => this.db.prepare(`SELECT id,workflow_id AS workflowId,agent_id AS agentId,worker_index AS workerIndex,attempt,execution_mode AS executionMode,state,current_activity AS currentActivity,progress_summary AS progressSummary,pid,updated_at AS updatedAt FROM agent_runs ${workflowId?"WHERE workflow_id=?":""} ORDER BY updated_at DESC`).all(...(workflowId?[workflowId]:[])), []) ?? []) as unknown as RegistryRun[]; }
 transcript(runId:string, offset=0, limit=50) { return this.safe(() => this.db.prepare("SELECT sequence,role,content_redacted AS content,content_bytes AS contentBytes,truncated,created_at AS createdAt FROM transcript_entries WHERE agent_run_id=? AND sequence>? ORDER BY sequence LIMIT ?").all(runId,Math.max(0,offset),Math.min(Math.max(1,limit),100)), []) ?? []; }
 close() { this.safe(() => this.db.prepare("UPDATE sessions SET state='closed',updated_at=?,closed_at=? WHERE id=?").run(now(),now(),this.sessionId)); try { this.db.close(); } catch {} }
}

export class MessageQueue {
 private readonly registry: AgentRegistry;
 constructor(registry: AgentRegistry) { this.registry = registry; }
 enqueue(input: Omit<RegistryMessage,"id"|"sessionId"|"state"|"createdAt"|"bodyTruncated"> & { id?:string; dedupeKey?:string }) { const value=cap(input.body); const id=input.id ?? randomUUID(); this.registry["safe"](() => this.registry.db.prepare("INSERT OR IGNORE INTO messages(id,session_id,workflow_id,source_kind,source_id,destination_kind,destination_id,kind,reply_to,dedupe_key,body,body_truncated,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'queued',?)").run(id,this.registry.sessionId,input.workflowId,clean(input.sourceKind,128),clean(input.sourceId,512),clean(input.destinationKind,128),clean(input.destinationId,512),input.kind,input.replyTo,input.dedupeKey ? clean(input.dedupeKey,512) : null,value.text,Number(value.truncated),now())); return id; }
 claimFor(destinationKind:string,destinationId:string,limit=50,claimTimeoutMs=30_000): RegistryMessage[] { const db=this.registry.db; return this.registry["safe"](() => { db.exec("BEGIN IMMEDIATE"); try { const t=now(); db.prepare("UPDATE messages SET state='queued',claimed_at=NULL WHERE state='claimed' AND claimed_at<?").run(t-claimTimeoutMs); const rows=db.prepare("SELECT * FROM messages WHERE destination_kind=? AND destination_id=? AND state='queued' ORDER BY created_at LIMIT ?").all(destinationKind,destinationId,Math.min(Math.max(1,limit),100)) as unknown as MessageRow[]; for(const row of rows) db.prepare("UPDATE messages SET state='claimed',claimed_at=? WHERE id=? AND state='queued'").run(t,row.id); db.exec("COMMIT"); return rows.map((row) => mapMessage({ ...row, state: "claimed" })); } catch(e) { try { db.exec("ROLLBACK"); } catch {} throw e; } }, []) ?? []; }
 markDelivered(id:string) { return (this.registry["safe"](() => this.registry.db.prepare("UPDATE messages SET state='delivered',delivered_at=? WHERE id=? AND state='claimed'").run(now(),id).changes > 0, false) ?? false); }
 acknowledge(id:string) { return (this.registry["safe"](() => this.registry.db.prepare("UPDATE messages SET state='acknowledged',acknowledged_at=? WHERE id=? AND state IN ('claimed','delivered')").run(now(),id).changes > 0, false) ?? false); }
 reply(questionId:string, input: Omit<RegistryMessage,"id"|"sessionId"|"state"|"createdAt"|"bodyTruncated"|"replyTo">) { const db=this.registry.db; return this.registry["safe"](() => { db.exec("BEGIN IMMEDIATE"); try { const q=db.prepare("SELECT state FROM messages WHERE id=? AND session_id=?").get(questionId,this.registry.sessionId) as {state:MessageState}|undefined; if(!q || ["addressed","cancelled","failed"].includes(q.state)) { db.exec("ROLLBACK"); return false; } const body=cap(input.body); const answerId=randomUUID(); db.prepare("INSERT INTO messages(id,session_id,workflow_id,source_kind,source_id,destination_kind,destination_id,kind,reply_to,body,body_truncated,state,created_at,delivered_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(answerId,this.registry.sessionId,input.workflowId,clean(input.sourceKind,128),clean(input.sourceId,512),clean(input.destinationKind,128),clean(input.destinationId,512),input.kind,questionId,body.text,Number(body.truncated),"delivered",now(),now()); const changed=db.prepare("UPDATE messages SET state='addressed',addressed_at=? WHERE id=? AND state NOT IN ('addressed','cancelled','failed')").run(now(),questionId).changes; if (!changed) { db.exec("ROLLBACK"); return false; } db.exec("COMMIT"); return true; } catch(e) { try { db.exec("ROLLBACK"); } catch {} throw e; } }, false) ?? false; }
 cancel(id:string) { this.registry["safe"](() => this.registry.db.prepare("UPDATE messages SET state='cancelled' WHERE id=? AND state NOT IN ('addressed','cancelled')").run(id)); }
 list(workflowId?:string): RegistryMessage[] { const rows = this.registry["safe"](() => this.registry.db.prepare(`SELECT * FROM messages ${workflowId?"WHERE workflow_id=?":""} ORDER BY created_at`).all(...(workflowId?[workflowId]:[])), []) ?? []; return (rows as unknown as MessageRow[]).map(mapMessage); }
}
