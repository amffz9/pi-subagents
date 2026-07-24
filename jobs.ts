export type SubagentJobMode = "single" | "parallel" | "chain";
export type SubagentJobStatus = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
export type SubagentWorkerStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface SubagentWorker<TWorkerResult = unknown> {
	agent: string;
	description: string;
	status: SubagentWorkerStatus;
	step?: number;
	/** Available as soon as this worker finishes, even while sibling workers continue. */
	result?: TWorkerResult;
}

export interface SubagentJob<TResult, TWorkerResult = unknown> {
	id: string;
	mode: SubagentJobMode;
	description: string;
	status: SubagentJobStatus;
	workers: SubagentWorker<TWorkerResult>[];
	startedAt: number;
	finishedAt?: number;
	result?: TResult;
	error?: string;
}

interface ManagedJob<TResult, TWorkerResult> extends SubagentJob<TResult, TWorkerResult> {
	controller: AbortController;
	completion: Promise<void>;
	notifyOnFinish: boolean;
}

export interface StartJobOptions<TResult, TWorkerResult = unknown> {
	mode: SubagentJobMode;
	description: string;
	workers: SubagentWorker<TWorkerResult>[];
	run: (signal: AbortSignal, jobId: string) => Promise<TResult>;
	/** Returns a reason when a completed result represents a failure. */
	failureReason?: (result: TResult) => string | undefined;
	/** @deprecated Prefer failureReason so failed jobs retain their reason. */
	isFailure?: (result: TResult) => boolean;
	notifyOnFinish?: boolean;
	cancelWhen?: AbortSignal;
}

export interface JobManagerHooks<TResult, TWorkerResult = unknown> {
	onChange?: () => void;
	onFinish?: (job: SubagentJob<TResult, TWorkerResult>) => void | Promise<void>;
}

const ACTIVE_STATUSES = new Set<SubagentJobStatus>(["queued", "running", "cancelling"]);

/** Manages in-memory subagent jobs for one Pi session runtime. */
export class SubagentJobManager<TResult, TWorkerResult = unknown> {
	private readonly jobs = new Map<string, ManagedJob<TResult, TWorkerResult>>();
	private readonly hooks: JobManagerHooks<TResult, TWorkerResult>;
	private readonly recentLimit: number;
	private sequence = 0;

	constructor(hooks: JobManagerHooks<TResult, TWorkerResult> = {}, recentLimit = 10) {
		this.hooks = hooks;
		this.recentLimit = recentLimit;
	}

	start(options: StartJobOptions<TResult, TWorkerResult>): SubagentJob<TResult, TWorkerResult> {
		const id = `sa-${Date.now().toString(36)}-${(++this.sequence).toString(36)}`;
		const controller = new AbortController();
		const job: ManagedJob<TResult, TWorkerResult> = {
			id,
			mode: options.mode,
			description: options.description,
			status: "queued",
			workers: options.workers.map((worker) => ({ ...worker })),
			startedAt: Date.now(),
			controller,
			completion: Promise.resolve(),
			notifyOnFinish: options.notifyOnFinish ?? true,
		};
		this.jobs.set(id, job);

		let removeCancelListener: (() => void) | undefined;
		if (options.cancelWhen) {
			const cancel = () => {
				job.error = "Subagent job was cancelled with its parent request.";
				controller.abort();
			};
			if (options.cancelWhen.aborted) cancel();
			else {
				options.cancelWhen.addEventListener("abort", cancel, { once: true });
				removeCancelListener = () => options.cancelWhen?.removeEventListener("abort", cancel);
			}
		}

		job.completion = Promise.resolve()
			.then(async () => {
				if (controller.signal.aborted) throw new Error("Subagent job was cancelled");
				job.status = "running";
				this.emitChange();
				job.result = await options.run(controller.signal, id);
				if (controller.signal.aborted) {
					job.status = "cancelled";
				} else {
					const failureReason = options.failureReason?.(job.result);
					if (failureReason !== undefined) {
						job.status = "failed";
						job.error = failureReason;
					} else if (options.isFailure?.(job.result)) {
						job.status = "failed";
						job.error = "Subagent job failed";
					} else {
						job.status = "completed";
					}
				}
			})
			.catch((error: unknown) => {
				job.error ??= error instanceof Error ? error.message : String(error);
				job.status = controller.signal.aborted ? "cancelled" : "failed";
			})
			.finally(async () => {
				removeCancelListener?.();
				job.finishedAt = Date.now();
				for (const worker of job.workers) {
					if (worker.status === "queued" || worker.status === "running") {
						worker.status = job.status === "cancelled" ? "cancelled" : "failed";
					}
				}
				this.pruneRecent();
				this.emitChange();
				if (job.notifyOnFinish) {
					try {
						await this.hooks.onFinish?.(this.publicJob(job));
					} catch {
						// Completion delivery must not turn a finished background job into an unhandled rejection.
					}
				}
			});

		this.emitChange();
		return this.publicJob(job);
	}

	setError(jobId: string, error: string): void {
		const job = this.jobs.get(jobId);
		if (!job) return;
		job.error = error;
		this.emitChange();
	}

	updateWorker(jobId: string, index: number, status: SubagentWorkerStatus, result?: TWorkerResult): void {
		const worker = this.jobs.get(jobId)?.workers[index];
		if (!worker) return;
		worker.status = status;
		if (result !== undefined) worker.result = result;
		this.emitChange();
	}

	get(jobId: string): SubagentJob<TResult, TWorkerResult> | undefined {
		const job = this.jobs.get(jobId);
		return job ? this.publicJob(job) : undefined;
	}

	list(): SubagentJob<TResult, TWorkerResult>[] {
		return [...this.jobs.values()]
			.sort((a, b) => b.startedAt - a.startedAt)
			.map((job) => this.publicJob(job));
	}

	active(): SubagentJob<TResult, TWorkerResult>[] {
		return this.list().filter((job) => ACTIVE_STATUSES.has(job.status));
	}

	async wait(jobId: string): Promise<SubagentJob<TResult, TWorkerResult> | undefined> {
		const job = this.jobs.get(jobId);
		if (!job) return undefined;
		await job.completion;
		return this.publicJob(job);
	}

	async cancel(
		jobId: string,
		notifyOnFinish = true,
		reason = "Subagent job was cancelled by the user.",
	): Promise<boolean> {
		const job = this.jobs.get(jobId);
		if (!job || !ACTIVE_STATUSES.has(job.status)) return false;
		job.notifyOnFinish = notifyOnFinish;
		job.status = "cancelling";
		job.error = reason;
		job.controller.abort();
		this.emitChange();
		await job.completion;
		return true;
	}

	async cancelAll(notifyOnFinish = false, reason = "Subagent job was cancelled during session shutdown."): Promise<void> {
		const active = [...this.jobs.values()].filter((job) => ACTIVE_STATUSES.has(job.status));
		for (const job of active) {
			job.notifyOnFinish = notifyOnFinish;
			job.status = "cancelling";
			job.error = reason;
			job.controller.abort();
		}
		this.emitChange();
		await Promise.allSettled(active.map((job) => job.completion));
	}

	private emitChange(): void {
		try {
			this.hooks.onChange?.();
		} catch {
			// UI/status hooks must not disrupt job lifecycle bookkeeping.
		}
	}

	private pruneRecent(): void {
		const finished = [...this.jobs.values()]
			.filter((job) => !ACTIVE_STATUSES.has(job.status))
			.sort((a, b) => b.finishedAt! - a.finishedAt!);
		for (const job of finished.slice(this.recentLimit)) this.jobs.delete(job.id);
	}

	private publicJob(job: ManagedJob<TResult, TWorkerResult>): SubagentJob<TResult, TWorkerResult> {
		return {
			id: job.id,
			mode: job.mode,
			description: job.description,
			status: job.status,
			workers: job.workers.map((worker) => ({ ...worker })),
			startedAt: job.startedAt,
			finishedAt: job.finishedAt,
			result: job.result,
			error: job.error,
		};
	}
}
