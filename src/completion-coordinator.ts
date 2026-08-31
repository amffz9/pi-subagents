/**
 * Decides if, when, and how a finished background workflow reaches the model.
 *
 * The rule this enforces: a delegation may wake the agent at most once. Every
 * resume workflow started by the same parent turn shares one barrier and
 * produces a single synthesis packet, so N finishing jobs can never each
 * provoke their own answer. If the user has since moved on, the packet is
 * downgraded to next-turn delivery rather than interrupting the new request.
 */

import { buildSynthesisContent, type CompletionPolicy, type SynthesisEntry } from "./completion-message.ts";
import type { CompletionOutbox } from "./outbox.ts";
import type { CompletionPacket } from "./state.ts";

export type DeliverAs = "steer" | "followUp" | "nextTurn";

export interface CoordinatorMessage {
	customType: string;
	content: string;
	display: boolean;
	details: unknown;
}

export interface CoordinatorHost {
	sendMessage(message: CoordinatorMessage, options: { deliverAs?: DeliverAs; triggerTurn?: boolean }): void;
	notify(text: string, level: "info" | "warning" | "error"): void;
	/** True when the agent is settled and a triggered turn would not interrupt anything. */
	isIdle(): boolean;
}

export interface StartedWorkflow {
	/** The job id; must match the `jobId` reported later to finish(). */
	id: string;
	policy: CompletionPolicy;
	parentTurnKey: string;
}

export interface FinishedWorkflow extends SynthesisEntry {
	description: string;
	policy: CompletionPolicy;
	parentTurnKey: string;
	startedAt: number;
	finishedAt?: number;
}

export interface CoordinatorDeps {
	outbox: CompletionOutbox;
	host: CoordinatorHost;
	messageType: string;
	byteLimit: number;
	now?: () => number;
	/** Builds the persisted message details for a packet. */
	buildDetails: (packet: CompletionPacket, workflows: readonly FinishedWorkflow[]) => unknown;
}

export class CompletionCoordinator {
	private readonly deps: CoordinatorDeps;
	private inputSeq = 0;
	/** Resume workflows still running, per parent turn. */
	private readonly outstanding = new Map<string, Set<string>>();
	/** Finished resume workflows waiting for their barrier to close. */
	private readonly collected = new Map<string, FinishedWorkflow[]>();
	/** Delivery context for packets waiting on an idle agent. */
	private readonly deferred = new Map<string, { workflows: FinishedWorkflow[]; turnKey: string }>();
	/** The packet a turn's results are still accumulating into, if it has not gone out. */
	private readonly openPackets = new Map<string, string>();
	/** Barriers already closed per turn, so a second one gets a distinct packet id. */
	private readonly barrierCount = new Map<string, number>();

	constructor(deps: CoordinatorDeps) {
		this.deps = deps;
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** Identity of the turn currently in progress; resume packets are bound to it. */
	currentTurnKey(): string {
		return `turn-${this.inputSeq}`;
	}

	/** A new user request begins; anything delegated before it is now stale. */
	noteUserInput(): void {
		this.inputSeq++;
	}

	start(workflow: StartedWorkflow): void {
		if (workflow.policy !== "resume") return;
		const group = this.outstanding.get(workflow.parentTurnKey) ?? new Set<string>();
		group.add(workflow.id);
		this.outstanding.set(workflow.parentTurnKey, group);
	}

	/** Drop a workflow that never reached its completion (cancelled before start). */
	abandon(workflowId: string, parentTurnKey: string): void {
		const group = this.outstanding.get(parentTurnKey);
		if (!group) return;
		group.delete(workflowId);
		if (group.size === 0) this.outstanding.delete(parentTurnKey);
	}

	finish(workflow: FinishedWorkflow): void {
		this.deps.host.notify(
			`Subagent job ${workflow.jobId} ${workflow.status}: ${workflow.description}`,
			workflow.status === "completed" ? "info" : workflow.status === "cancelled" ? "warning" : "error",
		);
		if (workflow.policy === "notify") return;
		if (workflow.policy === "nextTurn") {
			this.openPacket(`pkt-${workflow.jobId}`, [workflow], workflow.policy);
			this.tryDeliver(`pkt-${workflow.jobId}`, [workflow], workflow.parentTurnKey, "nextTurn");
			return;
		}
		const key = workflow.parentTurnKey;
		const group = this.outstanding.get(key);
		group?.delete(workflow.jobId);
		const collected = this.collected.get(key) ?? [];
		collected.push(workflow);
		this.collected.set(key, collected);
		// The barrier holds until every resume workflow from this turn is done.
		if (group && group.size > 0) return;
		this.outstanding.delete(key);
		this.collected.delete(key);
		this.closeBarrier(key, collected);
	}

	/**
	 * Turn a closed barrier into exactly one delivery.
	 *
	 * A sibling delegation started after an earlier one had already finished gets
	 * its own barrier. If that turn's previous packet is still waiting to go out,
	 * these results are folded into it so the turn still costs a single wake-up;
	 * if it has already been sent, they need a packet of their own — reusing the
	 * sent packet's id would drop them on the floor.
	 */
	private closeBarrier(key: string, workflows: FinishedWorkflow[]): void {
		const openId = this.openPackets.get(key);
		const open = openId ? this.deps.outbox.get(openId) : undefined;
		if (openId && open && (open.state === "pending" || open.state === "ready")) {
			const context = this.deferred.get(openId);
			const merged = [...(context?.workflows ?? []), ...workflows];
			this.deps.outbox.amend(
				openId,
				buildSynthesisContent(merged, this.deps.byteLimit),
				merged.map((workflow) => workflow.jobId),
			);
			this.deferred.set(openId, { workflows: merged, turnKey: context?.turnKey ?? key });
			this.tryDeliver(openId, merged, key, "followUp");
			this.forgetIfSent(key, openId);
			return;
		}
		const count = (this.barrierCount.get(key) ?? 0) + 1;
		this.barrierCount.set(key, count);
		const packetId = count === 1 ? `pkt-${key}` : `pkt-${key}#${count}`;
		this.openPackets.set(key, packetId);
		this.openPacket(packetId, workflows, "resume");
		this.tryDeliver(packetId, workflows, key, "followUp");
		this.forgetIfSent(key, packetId);
	}

	/** A packet that has left the outbox can no longer accept more results. */
	private forgetIfSent(key: string, packetId: string): void {
		const packet = this.deps.outbox.get(packetId);
		if (packet && (packet.state === "pending" || packet.state === "ready")) return;
		if (this.openPackets.get(key) === packetId) this.openPackets.delete(key);
	}

	/** The agent has settled; retry anything that was waiting for a safe moment. */
	noteSettled(): void {
		for (const packet of this.deps.outbox.ready()) {
			const context = this.deferred.get(packet.id);
			if (!context) continue;
			this.tryDeliver(packet.id, context.workflows, context.turnKey, "followUp");
			this.forgetIfSent(context.turnKey, packet.id);
		}
	}

	private openPacket(packetId: string, workflows: FinishedWorkflow[], policy: CompletionPolicy): void {
		const content = buildSynthesisContent(workflows, this.deps.byteLimit);
		this.deps.outbox.create({
			id: packetId,
			workflowIds: workflows.map((workflow) => workflow.jobId),
			policy,
			content,
			now: this.now(),
		});
		this.deps.outbox.transition(packetId, "ready", { readyAt: this.now() });
	}

	private tryDeliver(
		packetId: string,
		workflows: FinishedWorkflow[],
		turnKey: string,
		preferred: DeliverAs,
	): void {
		const packet = this.deps.outbox.get(packetId);
		if (!packet || packet.state !== "ready") return;
		// Retry context is dropped only once a send has actually succeeded.
		// Forgetting it before the attempt would strand a packet whose first
		// send threw: still "ready", but invisible to noteSettled forever.
		const settle = (delivered: boolean) => {
			if (delivered) this.deferred.delete(packetId);
			else this.deferred.set(packetId, { workflows, turnKey });
		};
		if (preferred === "nextTurn") {
			settle(this.send(packetId, "nextTurn", workflows));
			return;
		}
		if (turnKey !== this.currentTurnKey()) {
			// The user started something else. Waking the agent now would answer a
			// stale request over the top of the current one.
			settle(this.send(packetId, "nextTurn", workflows, { downgradedTo: "nextTurn" }));
			return;
		}
		if (!this.deps.host.isIdle()) {
			this.deferred.set(packetId, { workflows, turnKey });
			return;
		}
		settle(this.send(packetId, "followUp", workflows));
	}

	private send(
		packetId: string,
		deliverAs: DeliverAs,
		workflows: readonly FinishedWorkflow[],
		patch: Partial<CompletionPacket> = {},
	): boolean {
		const packet = this.deps.outbox.get(packetId);
		if (!packet) return false;
		// Mark the attempt before sending so a crash mid-send is recoverable.
		if (!this.deps.outbox.transition(packetId, "delivering", patch)) return false;
		const marked = this.deps.outbox.get(packetId);
		try {
			this.deps.host.sendMessage(
				{
					customType: this.deps.messageType,
					content: packet.content,
					display: true,
					details: this.deps.buildDetails(marked ?? packet, workflows),
				},
				// nextTurn queues for the user's next prompt and never wakes the
				// agent; triggerTurn is ignored for it and deliberately unset.
				deliverAs === "nextTurn" ? { deliverAs: "nextTurn" } : { deliverAs: "followUp", triggerTurn: true },
			);
		} catch {
			// A failed send must not lose the result; return it for a later retry.
			this.deps.outbox.transition(packetId, "ready");
			return false;
		}
		this.deps.outbox.transition(packetId, "delivered", { deliveredAt: this.now() });
		return true;
	}

	/**
	 * Settle restored state against the transcript, then flush anything still
	 * owed. A packet restored from a previous process never triggers a turn:
	 * the request it belonged to is over, so it is queued for the next one.
	 */
	reconcile(deliveredPacketIds: ReadonlySet<string>): { consumed: string[]; retried: string[]; flushed: string[] } {
		const settled = this.deps.outbox.reconcile(deliveredPacketIds);
		const flushed: string[] = [];
		for (const packet of this.deps.outbox.ready()) {
			if (this.send(packet.id, "nextTurn", [], { downgradedTo: "nextTurn" })) flushed.push(packet.id);
		}
		return { ...settled, flushed };
	}
}
