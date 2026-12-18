/**
 * Benchmark duration + LLM token-throughput measurement helpers.
 *
 * Pure logic only — no I/O, no Pi imports — so it can be unit-tested with
 * a fake clock and synthetic events. The extension wires this into Pi's
 * real lifecycle events:
 *
 *   - `before_provider_request`  → marks LLM request initiation
 *   - `message_end` (assistant)  → provider-reported usage + request end
 *
 * Token accounting uses `message.usage.output` (provider-reported generated
 * output tokens; reasoning tokens are already included in `output` per the
 * Pi message-types docs, so they are never added twice). Input, cacheRead
 * and tool-result usage are never counted.
 */

export interface TaskMetrics {
	/** Provider-reported generated output tokens, or null when usage metadata was missing. */
	output_tokens: number | null;
	/** Total LLM request duration in seconds, or null when request timing was incomplete. */
	inference_duration_seconds: number | null;
	/** output_tokens / inference_duration_seconds, or null when unavailable/zero. */
	tokens_per_second: number | null;
}

export interface RunAggregate extends TaskMetrics {}

/** Events/usage shape consumed from Pi (structural typing — no Pi import). */
export interface AssistantMessageLike {
	role: string;
	usage?: { output?: number; reasoning?: number; input?: number; cacheRead?: number } | null;
	[key: string]: unknown;
}

/**
 * Collects per-task token usage and LLM request timing for one benchmark run.
 *
 * Lifecycle:
 *   beginRun()  → reset all state (call before the first task of a run)
 *   beginTask() → reset per-task counters (call before each task)
 *   onRequestStart() / onAssistantMessage() ← fed by Pi events while active
 *   taskMetrics() → snapshot the current task
 *   endRun() → deactivate; events after this are ignored
 *
 * Inactive state (between runs) drops all events, so unrelated Pi
 * conversations can never contaminate a benchmark run.
 */
export class MetricsCollector {
	private active = false;
	private readonly seen = new WeakSet<object>();
	private lastRequestStart: number | null = null;
	private taskTokens = 0;
	private taskInferenceMs = 0;
	/** assistant messages counted without usage metadata */
	private taskMissingUsage = 0;
	/** assistant messages counted without a paired request-start timestamp */
	private taskUnpaired = 0;
	private readonly now: () => number;

	constructor(now: () => number = () => performance.now()) {
		this.now = now;
	}

	beginRun(): void {
		this.active = true;
		this.beginTask();
	}

	endRun(): void {
		this.active = false;
		this.lastRequestStart = null;
	}

	beginTask(): void {
		this.taskTokens = 0;
		this.taskInferenceMs = 0;
		this.taskMissingUsage = 0;
		this.taskUnpaired = 0;
		this.lastRequestStart = null;
	}

	/** Fed by Pi's `before_provider_request` event. */
	onRequestStart(): void {
		if (!this.active) return;
		this.lastRequestStart = this.now();
	}

	/**
	 * Fed by Pi's `message_end` event for assistant messages. Duplicate
	 * deliveries of the same message object are ignored (WeakSet identity).
	 */
	onAssistantMessage(message: AssistantMessageLike): void {
		if (!this.active) return;
		if (message.role !== "assistant") return;
		if (this.seen.has(message)) return;
		this.seen.add(message);

		const usage = message.usage;
		if (usage == null || typeof usage.output !== "number") {
			this.taskMissingUsage++;
		} else {
			// `output` already includes reasoning tokens — do not add usage.reasoning.
			this.taskTokens += usage.output;
		}

		const start = this.lastRequestStart;
		if (start != null) {
			this.taskInferenceMs += this.now() - start;
			this.lastRequestStart = null;
		} else {
			// No request-initiation timestamp paired with this response.
			this.taskUnpaired++;
		}
	}

	/** Snapshot per-task metrics. Unavailable values are null (never fabricated). */
	taskMetrics(): TaskMetrics {
		const seconds = this.taskInferenceMs / 1000;
		const outputTokens = this.taskMissingUsage > 0 ? null : this.taskTokens;
		// Partial request timing would be misleading → null.
		const inferenceSeconds = this.taskUnpaired > 0 ? null : seconds;
		const tps =
			outputTokens != null && inferenceSeconds != null && inferenceSeconds > 0
				? outputTokens / inferenceSeconds
				: null;
		return { output_tokens: outputTokens, inference_duration_seconds: inferenceSeconds, tokens_per_second: tps };
	}
}

/**
 * Aggregate across tasks: cumulative tokens / cumulative LLM request duration.
 * Never averages per-task throughputs. If ANY task lacks usage or timing, the
 * aggregate is marked unavailable (null) instead of computing a misleading
 * partial result.
 */
export function aggregateRunMetrics(perTask: TaskMetrics[]): RunAggregate {
	let tokens = 0;
	let seconds = 0;
	for (const t of perTask) {
		if (t.output_tokens == null || t.inference_duration_seconds == null) {
			return { output_tokens: null, inference_duration_seconds: null, tokens_per_second: null };
		}
		tokens += t.output_tokens;
		seconds += t.inference_duration_seconds;
	}
	return {
		output_tokens: tokens,
		inference_duration_seconds: seconds,
		tokens_per_second: seconds > 0 ? tokens / seconds : null,
	};
}

// ── Formatting ──────────────────────────────────────────────────────────────

/** Exactly three decimal places, or "N/A" for null/undefined. */
export function fmt3(value: number | null | undefined): string {
	return value == null || !Number.isFinite(value) ? "N/A" : value.toFixed(3);
}

/** Exactly one decimal place ("%.1f"), or "N/A" for null/undefined. */
export function fmt1(value: number | null | undefined): string {
	return value == null || !Number.isFinite(value) ? "N/A" : value.toFixed(1);
}

/** Round to 3 decimals for JSON storage (keeps JSON numbers, trims float noise). */
export function round3(value: number | null | undefined): number | null {
	return value == null || !Number.isFinite(value) ? null : Math.round(value * 1000) / 1000;
}

export interface FinalSummaryInput {
	passed: number;
	total: number;
	model: string;
	failed: number;
	durationSeconds: number | null;
	tokensPerSecond: number | null;
	resultFile: string;
}

/**
 * Final benchmark summary block. The two new lines ("Duration:" and
 * "Tokens/second:") sit immediately after "Failed:" and before "Results:".
 */
export function formatFinalSummary(input: FinalSummaryInput): string {
	const pct = Math.round((input.passed / input.total) * 100);
	return (
		`${"═".repeat(60)}\n` +
		`  FINAL SCORE: ${input.passed}/${input.total} passed (${pct}%)\n` +
		`  Model: ${input.model}\n` +
		`  Failed: ${input.failed}\n` +
		`  Duration: ${fmt3(input.durationSeconds)} seconds\n` +
		`  Tokens/second: ${fmt1(input.tokensPerSecond)}\n` +
		`  Results: ${input.resultFile}\n` +
		`${"═".repeat(60)}`
	);
}

/** One-line duration/throughput suffix for /bench-results, N/A for legacy files. */
export function formatRunMetricsLine(summary: Record<string, unknown> | undefined): string {
	const dur = summary ? (summary.duration_seconds as number | null | undefined) : undefined;
	const tps = summary ? (summary.tokens_per_second as number | null | undefined) : undefined;
	return `Duration: ${fmt3(typeof dur === "number" ? dur : null)}s, Tokens/second: ${fmt1(typeof tps === "number" ? tps : null)}`;
}