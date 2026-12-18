/**
 * Benchmark throughput measurement helpers (metrics schema v2).
 *
 * Three throughput metrics:
 *
 *   Generation t/s  = sum(backend predicted_n) / sum(backend predicted_ms)
 *                     Pure decoding speed as reported by the inference
 *                     backend (llama-server `timings` block). Excludes
 *                     prompt processing, queueing, network, tools.
 *   Inference t/s   = sum(provider usage.output) / sum(request duration)
 *                     Request-level: dispatch → response complete. Includes
 *                     prefill + generation + streaming overhead; excludes
 *                     tool execution, verification, workspace management.
 *   Effective t/s   = sum(provider usage.output) / benchmark wall-clock
 *                     Everything: prep, inference, tools, verification,
 *                     retries, cleanup, inter-task gaps. Monotonic clock.
 *
 * Pure logic only — no I/O, no Pi imports — so it can be unit-tested with
 * a fake clock and synthetic events. The extension wires this into Pi's
 * real lifecycle events (verified present in installed Pi 1.10.0):
 *
 *   - `before_provider_request`   → marks LLM request initiation
 *   - `provider_stream_event`     → raw parsed provider chunks; the
 *                                    llama-server adapter extracts the
 *                                    authoritative `timings` block
 *   - `message_end` (assistant)   → provider-reported usage + request end
 *
 * Token accounting uses `message.usage.output` (provider-reported generated
 * output tokens; reasoning tokens are already included in `output` per the
 * OpenAI/llama-server semantics, so they are never added twice). Input,
 * cacheRead and tool-result usage are never counted. Provider token counts
 * and backend `predicted_n` counts are tracked separately — they are not
 * assumed equal.
 */

export const METRICS_SCHEMA_VERSION = 2;

// ── Backend timing adapters ─────────────────────────────────────────────────

/** Authoritative generation timings reported by an inference backend. */
export interface BackendGenerationTimings {
	/** Adapter that produced these timings (e.g. "llama-server"). */
	source: string;
	/** Backend-reported generated token count (`timings.predicted_n`). */
	predictedN: number;
	/** Backend-reported generation duration in ms (`timings.predicted_ms`). */
	predictedMs: number;
	/** Prompt tokens (`timings.prompt_n`), when reported. */
	promptN: number | null;
	/** Prompt processing duration in ms (`timings.prompt_ms`), when reported. */
	promptMs: number | null;
}

/** Structural shape of Pi's `provider_stream_event` (no Pi import). */
export interface ProviderStreamEventLike {
	provider?: string;
	api?: string;
	model?: string;
	data?: unknown;
}

const isPosFinite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const isNonNegFinite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * llama-server adapter: extract the `timings` block from a raw
 * OpenAI-compatible chat-completion chunk. llama-server attaches `timings`
 * to the final content chunk of a streamed response (and to non-streaming
 * responses); it contains cumulative per-request values. Intermediate or
 * duplicate deliveries are overwritten by the last one seen (final wins).
 *
 * Returns null for chunks without a valid timings block — the collector
 * stays provider-independent and simply records "no backend timing" for
 * that request.
 */
export function extractLlamaServerTimings(data: unknown): BackendGenerationTimings | null {
	if (data == null || typeof data !== "object") return null;
	const timings = (data as Record<string, unknown>).timings;
	if (timings == null || typeof timings !== "object") return null;
	const t = timings as Record<string, unknown>;
	if (!isPosFinite(t.predicted_n) || !isNonNegFinite(t.predicted_ms)) return null;
	return {
		source: "llama-server",
		predictedN: t.predicted_n,
		predictedMs: t.predicted_ms,
		promptN: isNonNegFinite(t.prompt_n) ? t.prompt_n : null,
		promptMs: isNonNegFinite(t.prompt_ms) ? t.prompt_ms : null,
	};
}

// ── Per-request records ─────────────────────────────────────────────────────

interface RequestRecord {
	/** Monotonic ms timestamp when the request was dispatched (null = unpaired). */
	startMs: number | null;
	/** Monotonic ms timestamp when the assistant response completed. */
	endMs: number | null;
	/** Provider-reported output tokens for this response (null = missing). */
	usageOutput: number | null;
	/** Backend timings, if observed on the response stream. */
	timings: BackendGenerationTimings | null;
	closed: boolean;
}

// ── Result shapes ───────────────────────────────────────────────────────────

export interface TaskMetrics {
	/** Provider-reported generated output tokens; null when any request lacked usage. */
	output_tokens: number | null;
	/** Backend-reported generated tokens (predicted_n); null when any request lacked timings. */
	generation_output_tokens: number | null;
	/** Sum of backend prompt-processing durations (seconds); null when unavailable. */
	prompt_processing_duration_seconds: number | null;
	/** Sum of backend generation durations predicted_ms (seconds); null when unavailable. */
	generation_duration_seconds: number | null;
	/** Total LLM request duration (dispatch → response complete), seconds; null when incomplete. */
	inference_duration_seconds: number | null;
	/** generation_output_tokens / generation_duration_seconds, or null. */
	generation_tokens_per_second: number | null;
	/** output_tokens / inference_duration_seconds, or null. */
	inference_tokens_per_second: number | null;
	/** Effective (wall-clock) throughput; caller supplies wall seconds. null when unavailable. */
	effective_tokens_per_second: number | null;
	/** Backward-compatible alias of inference_tokens_per_second (same historical meaning). */
	tokens_per_second: number | null;
	/** Measurement sources + completeness + request coverage. */
	metrics_metadata: MetricsMetadata;
}

export interface MetricsMetadata {
	generation_timing_source: string | null;
	inference_timing_source: "pi-request-lifecycle" | null;
	wall_clock_source: "monotonic" | null;
	output_token_source: "provider-usage" | null;
	generation_metrics_complete: boolean;
	inference_metrics_complete: boolean;
	effective_metrics_complete: boolean;
	llm_requests: number;
	requests_with_token_usage: number;
	requests_with_generation_timing: number;
	requests_with_inference_timing: number;
}

export interface RunAggregate extends TaskMetrics {
	/** Benchmark wall-clock duration in seconds (effective denominator). */
	wall_clock_seconds: number | null;
}

/** Events/usage shape consumed from Pi (structural typing — no Pi import). */
export interface AssistantMessageLike {
	role: string;
	usage?: { output?: number; reasoning?: number; input?: number; cacheRead?: number } | null;
	[key: string]: unknown;
}

/** Sum-based safe division: null for missing/non-positive denominators. Never NaN/Infinity. */
export function safeRate(numerator: number | null, denominatorSeconds: number | null): number | null {
	if (numerator == null || denominatorSeconds == null) return null;
	if (!Number.isFinite(numerator) || !Number.isFinite(denominatorSeconds) || denominatorSeconds <= 0) return null;
	return numerator / denominatorSeconds;
}

// ── Collector ───────────────────────────────────────────────────────────────

/**
 * Collects per-request and per-task throughput measurements for one benchmark
 * run. Provider-independent: usage comes from assistant message metadata,
 * backend timings from optional stream-event adapters (llama-server by
 * default). Inactive state (between runs) drops all events, so unrelated Pi
 * conversations can never contaminate a benchmark run.
 */
export class MetricsCollector {
	private active = false;
	private readonly seen = new WeakSet<object>();
	/** Open/closed request records for the current task. */
	private requests: RequestRecord[] = [];
	/** assistant messages seen without usage metadata (diagnostic count) */
	private taskMissingUsage = 0;
	/** assistant messages that could not be paired with a request start */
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
		// Records are kept so post-run snapshots remain readable; the next
		// beginRun/beginTask resets them.
	}

	beginTask(): void {
		// Requests left open (aborted/interrupted streams) keep null timing —
		// they belong to the previous task and make its inference metric
		// incomplete rather than being silently dropped.
		this.taskMissingUsage = 0;
		this.taskUnpaired = 0;
		this.requests = [];
	}

	/** Fed by Pi's `before_provider_request` event. */
	onRequestStart(): void {
		if (!this.active) return;
		this.requests.push({ startMs: this.now(), endMs: null, usageOutput: null, timings: null, closed: false });
	}

	/**
	 * Fed by Pi's `provider_stream_event` event. Extracts backend timings via
	 * the registered adapters (llama-server). Timings attach to the most
	 * recent OPEN request; later deliveries overwrite earlier ones so the
	 * final cumulative value wins.
	 */
	onProviderStreamEvent(event: ProviderStreamEventLike | null | undefined): void {
		if (!this.active || event == null) return;
		const timings = extractLlamaServerTimings(event.data);
		if (timings == null) return;
		for (let i = this.requests.length - 1; i >= 0; i--) {
			const r = this.requests[i]!;
			if (!r.closed) {
				r.timings = timings; // last (final, cumulative) delivery wins
				return;
			}
		}
		// No open request: unattributable — dropped, never fabricated.
	}

	/**
	 * Fed by Pi's `message_end` event for assistant messages. Duplicate
	 * deliveries of the same message object are ignored (WeakSet identity).
	 * Closes the most recent open request and records its duration + usage.
	 */
	onAssistantMessage(message: AssistantMessageLike): void {
		if (!this.active) return;
		if (message.role !== "assistant") return;
		if (this.seen.has(message)) return;
		this.seen.add(message);

		// Close the most recent open request (tool calls between requests are
		// excluded: only dispatch→response-complete spans are recorded).
		let record: RequestRecord | null = null;
		for (let i = this.requests.length - 1; i >= 0; i--) {
			if (!this.requests[i]!.closed) {
				record = this.requests[i]!;
				record.endMs = this.now();
				record.closed = true;
				break;
			}
		}

		const usage = message.usage;
		if (usage == null || typeof usage.output !== "number") {
			this.taskMissingUsage++;
		} else if (record) {
			// `output` already includes reasoning tokens — do not add usage.reasoning.
			record.usageOutput = usage.output;
		} else {
			this.taskMissingUsage++;
		}

		if (record == null) {
			// No request-initiation timestamp paired with this response.
			this.taskUnpaired++;
		}
	}

	/** Snapshot per-task metrics. Unavailable values are null (never fabricated). */
	taskMetrics(wallSeconds?: number | null): TaskMetrics {
		const records = this.requests;
		const llmRequests = records.length;
		let sumUsage = 0;
		let sumPredictedN = 0;
		let sumPredictedMs = 0;
		let sumPromptMs = 0;
		let sumInferenceMs = 0;
		let withUsage = 0;
		let withGenTiming = 0;
		let withPromptTiming = 0;
		let withInfTiming = 0;
		let genSource: string | null = null;
		let genSourceConflict = false;

		for (const r of records) {
			if (r.usageOutput != null) {
				sumUsage += r.usageOutput;
				withUsage++;
			}
			if (r.timings != null) {
				withGenTiming++;
				sumPredictedN += r.timings.predictedN;
				sumPredictedMs += r.timings.predictedMs;
				if (r.timings.promptMs != null) {
					withPromptTiming++;
					sumPromptMs += r.timings.promptMs;
				}
				if (genSource == null) genSource = r.timings.source;
				else if (genSource !== r.timings.source) genSourceConflict = true;
			}
			if (r.startMs != null && r.endMs != null) {
				sumInferenceMs += r.endMs - r.startMs;
				withInfTiming++;
			}
		}

		const completeUsage = llmRequests > 0 && withUsage === llmRequests && this.taskMissingUsage === 0 && this.taskUnpaired === 0;
		const completeGen = llmRequests > 0 && withGenTiming === llmRequests;
		const completeInf = llmRequests > 0 && withInfTiming === llmRequests && this.taskUnpaired === 0;

		const outputTokens = completeUsage ? sumUsage : null;
		const generationOutputTokens = completeGen ? sumPredictedN : null;
		const promptSeconds = completeGen && withPromptTiming === llmRequests ? sumPromptMs / 1000 : null;
		const generationSeconds = completeGen ? sumPredictedMs / 1000 : null;
		const inferenceSeconds = completeInf ? sumInferenceMs / 1000 : null;

		const generationTps = safeRate(generationOutputTokens, generationSeconds);
		const inferenceTps = safeRate(outputTokens, inferenceSeconds);
		const effectiveTps = safeRate(outputTokens, wallSeconds ?? null);

		return {
			output_tokens: outputTokens,
			generation_output_tokens: generationOutputTokens,
			prompt_processing_duration_seconds: promptSeconds,
			generation_duration_seconds: generationSeconds,
			inference_duration_seconds: inferenceSeconds,
			generation_tokens_per_second: generationTps,
			inference_tokens_per_second: inferenceTps,
			effective_tokens_per_second: effectiveTps,
			tokens_per_second: inferenceTps,
			metrics_metadata: {
				generation_timing_source: completeGen && !genSourceConflict ? genSource : null,
				inference_timing_source: completeInf ? "pi-request-lifecycle" : null,
				wall_clock_source: wallSeconds != null ? "monotonic" : null,
				output_token_source: completeUsage ? "provider-usage" : null,
				generation_metrics_complete: generationTps != null,
				inference_metrics_complete: inferenceTps != null,
				effective_metrics_complete: effectiveTps != null,
				llm_requests: llmRequests,
				requests_with_token_usage: withUsage,
				requests_with_generation_timing: withGenTiming,
				requests_with_inference_timing: withInfTiming,
			},
		};
	}
}

/**
 * Aggregate across tasks: summed tokens / summed durations — never an average
 * of task or request throughputs. Each metric's completeness is derived
 * independently: if ANY task lacks the measurements for a metric, that
 * metric is null (partial requests are never silently excluded).
 */
export function aggregateRunMetrics(perTask: TaskMetrics[], wallSeconds?: number | null): RunAggregate {
	let outputTokens = 0;
	let generationTokens = 0;
	let generationSeconds = 0;
	let promptSeconds = 0;
	let inferenceSeconds = 0;
	let usageComplete = true;
	let genComplete = true;
	let infComplete = true;
	let genSource: string | null = null;
	let genSourceConflict = false;

	for (const t of perTask) {
		if (t.output_tokens == null) usageComplete = false;
		else outputTokens += t.output_tokens;
		if (t.generation_output_tokens == null || t.generation_duration_seconds == null) genComplete = false;
		else {
			generationTokens += t.generation_output_tokens;
			generationSeconds += t.generation_duration_seconds;
		}
		if (t.prompt_processing_duration_seconds != null) promptSeconds += t.prompt_processing_duration_seconds;
		if (t.inference_duration_seconds == null) infComplete = false;
		else inferenceSeconds += t.inference_duration_seconds;
		const src = t.metrics_metadata?.generation_timing_source;
		if (src != null) {
			if (genSource == null) genSource = src;
			else if (genSource !== src) genSourceConflict = true;
		}
	}

	const tokens = usageComplete && perTask.length > 0 ? outputTokens : null;
	const genTokens = genComplete && perTask.length > 0 ? generationTokens : null;
	const genDur = genComplete && perTask.length > 0 ? generationSeconds : null;
	const infDur = infComplete && perTask.length > 0 ? inferenceSeconds : null;
	const wall = wallSeconds != null && Number.isFinite(wallSeconds) ? wallSeconds : null;

	const generationTps = safeRate(genTokens, genDur);
	const inferenceTps = safeRate(tokens, infDur);
	const effectiveTps = safeRate(tokens, wall);

	// Aggregate metadata: coverage summed across tasks.
	let llmRequests = 0;
	let withUsage = 0;
	let withGen = 0;
	let withInf = 0;
	for (const t of perTask) {
		const m = t.metrics_metadata;
		if (!m) continue;
		llmRequests += m.llm_requests;
		withUsage += m.requests_with_token_usage;
		withGen += m.requests_with_generation_timing;
		withInf += m.requests_with_inference_timing;
	}

	return {
		output_tokens: tokens,
		generation_output_tokens: genTokens,
		prompt_processing_duration_seconds: genComplete && perTask.length > 0 ? promptSeconds : null,
		generation_duration_seconds: genDur,
		inference_duration_seconds: infDur,
		generation_tokens_per_second: generationTps,
		inference_tokens_per_second: inferenceTps,
		effective_tokens_per_second: effectiveTps,
		tokens_per_second: inferenceTps,
		wall_clock_seconds: wall,
		metrics_metadata: {
			generation_timing_source: generationTps != null && !genSourceConflict ? genSource : null,
			inference_timing_source: inferenceTps != null ? "pi-request-lifecycle" : null,
			wall_clock_source: effectiveTps != null ? "monotonic" : null,
			output_token_source: inferenceTps != null || effectiveTps != null ? "provider-usage" : null,
			generation_metrics_complete: generationTps != null,
			inference_metrics_complete: inferenceTps != null,
			effective_metrics_complete: effectiveTps != null,
			llm_requests: llmRequests,
			requests_with_token_usage: withUsage,
			requests_with_generation_timing: withGen,
			requests_with_inference_timing: withInf,
		},
	};
}

// ── Formatting ──────────────────────────────────────────────────────────────

/** Exactly three decimal places, or "N/A" for null/undefined/non-finite. */
export function fmt3(value: number | null | undefined): string {
	return value == null || !Number.isFinite(value) ? "N/A" : value.toFixed(3);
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
	outputTokens: number | null;
	generationTps: number | null;
	inferenceTps: number | null;
	effectiveTps: number | null;
	resultFile: string;
}

/**
 * Final benchmark summary block. Throughput lines sit immediately after
 * "Failed:" and before "Results:". All throughput values and the duration
 * use exactly three decimals; unavailable measurements render as N/A.
 */
export function formatFinalSummary(input: FinalSummaryInput): string {
	const pct = Math.round((input.passed / input.total) * 100);
	const tokens = input.outputTokens != null && Number.isFinite(input.outputTokens) ? String(Math.round(input.outputTokens)) : "N/A";
	return (
		`${"═".repeat(60)}\n` +
		`  FINAL SCORE: ${input.passed}/${input.total} passed (${pct}%)\n` +
		`  Model: ${input.model}\n` +
		`  Failed: ${input.failed}\n` +
		`  Duration: ${fmt3(input.durationSeconds)} seconds\n` +
		`  Output tokens: ${tokens}\n` +
		`  Generation t/s: ${fmt3(input.generationTps)}\n` +
		`  Inference t/s: ${fmt3(input.inferenceTps)}\n` +
		`  Effective t/s: ${fmt3(input.effectiveTps)}\n` +
		`  Results: ${input.resultFile}\n` +
		`${"═".repeat(60)}`
	);
}

/**
 * Compact metrics line for /bench-results summaries.
 *
 * Historical compatibility: files written before schema v2 carry only
 * `tokens_per_second`. In this fork's earlier metric implementation that
 * field was computed as output_tokens / LLM request duration — the same
 * methodology as inference throughput — so it is surfaced as
 * "Inference t/s" for those files. Upstream result files never contained
 * the field and render as N/A. Unknown metrics always render N/A.
 */
export function formatRunMetricsLine(summary: Record<string, unknown> | undefined): string {
	const num = (key: string): number | null => {
		const v = summary?.[key];
		return typeof v === "number" && Number.isFinite(v) ? v : null;
	};
	const dur = num("duration_seconds");
	const gen = num("generation_tokens_per_second");
	// Legacy fallback: tokens_per_second == inference methodology (see doc above).
	const inf = num("inference_tokens_per_second") ?? num("tokens_per_second");
	const eff = num("effective_tokens_per_second");
	const tokens = num("output_tokens");
	const tokenPart = tokens != null ? `, Output tokens: ${Math.round(tokens)}` : "";
	return `Duration: ${fmt3(dur)}s${tokenPart}, Generation t/s: ${fmt3(gen)}, Inference t/s: ${fmt3(inf)}, Effective t/s: ${fmt3(eff)}`;
}

/**
 * Per-task metrics suffix for result listings. Same legacy fallback as
 * formatRunMetricsLine.
 */
export function formatTaskMetricsSuffix(result: Record<string, unknown> | undefined): string {
	const num = (key: string): number | null => {
		const v = result?.[key];
		return typeof v === "number" && Number.isFinite(v) ? v : null;
	};
	const tokens = num("output_tokens");
	const gen = num("generation_tokens_per_second");
	const inf = num("inference_tokens_per_second") ?? num("tokens_per_second");
	const eff = num("effective_tokens_per_second");
	const tok = tokens != null ? `${Math.round(tokens)} tok` : "N/A tok";
	return `${tok} | Gen ${fmt3(gen)} | Inf ${fmt3(inf)} | Eff ${fmt3(eff)} t/s`;
}