/**
 * Completion packet outbox.
 *
 * Delivery of a background result is at-least-once with transcript dedupe: a
 * packet moves to "delivering" *before* the send, so a crash mid-send leaves
 * evidence. On restore, a packet whose id appears in the session transcript is
 * marked consumed, and one that does not is returned to "ready" for a retry.
 * Without this a failed send was simply swallowed and the result was lost.
 */

import type { CompletionPolicy } from "./completion-message.ts";
import { isTerminalPacket, type CompletionPacket, type PacketState, type SubagentsState } from "./state.ts";

/** The slice of the durable store the outbox needs; DurableStore satisfies it structurally. */
export interface OutboxStore {
	readonly state: SubagentsState;
	update(mutate: (state: SubagentsState) => void): void;
}

const LEGAL_TRANSITIONS: Record<PacketState, readonly PacketState[]> = {
	pending: ["ready", "abandoned"],
	ready: ["delivering", "abandoned"],
	// "ready" again is the crash-recovery path for a send that never landed.
	delivering: ["delivered", "ready", "abandoned"],
	delivered: ["consumed"],
	consumed: [],
	abandoned: [],
};

export interface CreatePacketOptions {
	id: string;
	workflowIds: string[];
	policy: CompletionPolicy;
	content: string;
	now?: number;
}

export class CompletionOutbox {
	private readonly store: OutboxStore;

	constructor(store: OutboxStore) {
		this.store = store;
	}

	/** Create a packet, or return the existing one for this id (delivery is per-barrier). */
	create(options: CreatePacketOptions): CompletionPacket {
		const existing = this.get(options.id);
		if (existing) return existing;
		const packet: CompletionPacket = {
			id: options.id,
			workflowIds: [...options.workflowIds],
			policy: options.policy,
			state: "pending",
			createdAt: options.now ?? Date.now(),
			content: options.content,
		};
		this.store.update((state) => {
			state.outbox.push(packet);
		});
		return packet;
	}

	get(id: string): CompletionPacket | undefined {
		return this.store.state.outbox.find((packet) => packet.id === id);
	}

	list(): readonly CompletionPacket[] {
		return this.store.state.outbox;
	}

	/** Packets waiting for a delivery attempt. */
	ready(): CompletionPacket[] {
		return this.store.state.outbox.filter((packet) => packet.state === "ready");
	}

	/**
	 * Fold more results into a packet that has not gone out yet. Refused once the
	 * packet is in flight — rewriting content the model may already have read
	 * would make the transcript disagree with the outbox.
	 */
	amend(id: string, content: string, workflowIds: readonly string[]): boolean {
		const packet = this.get(id);
		if (!packet || (packet.state !== "pending" && packet.state !== "ready")) return false;
		this.store.update((state) => {
			const target = state.outbox.find((entry) => entry.id === id);
			if (!target) return;
			target.content = content;
			target.workflowIds = [...workflowIds];
		});
		return true;
	}

	/** Apply a state change, rejecting transitions the lifecycle does not allow. */
	transition(id: string, next: PacketState, patch: Partial<CompletionPacket> = {}): boolean {
		const packet = this.get(id);
		if (!packet) return false;
		if (!LEGAL_TRANSITIONS[packet.state].includes(next)) return false;
		this.store.update((state) => {
			const target = state.outbox.find((entry) => entry.id === id);
			if (!target) return;
			Object.assign(target, patch);
			target.state = next;
		});
		return true;
	}

	/**
	 * Settle the outbox against what the session transcript actually contains.
	 * Packets seen in the transcript are consumed; a packet stuck mid-send that
	 * left no trace is retried rather than silently dropped.
	 */
	reconcile(deliveredIds: ReadonlySet<string>): { consumed: string[]; retried: string[] } {
		const consumed: string[] = [];
		const retried: string[] = [];
		this.store.update((state) => {
			for (const packet of state.outbox) {
				if (deliveredIds.has(packet.id)) {
					if (!isTerminalPacket(packet.state) || packet.state === "delivered") {
						packet.state = "consumed";
						consumed.push(packet.id);
					}
					continue;
				}
				if (packet.state === "delivering") {
					packet.state = "ready";
					retried.push(packet.id);
				}
			}
		});
		return { consumed, retried };
	}
}
