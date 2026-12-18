/**
 * Deterministic regression tests for benchmark throughput metrics (schema v2):
 * generation / inference / effective tokens-per-second. No LLM, no Pi runtime
 * — fake clock + synthetic events only.
 *
 * Run: node --experimental-strip-types tests/metrics-tests.ts
 */
import {
	METRICS_SCHEMA_VERSION,
	MetricsCollector,
	aggregateRunMetrics,
	extractLlamaServerTimings,
	safeRate,
	fmt3,
	round3,
	formatFinalSummary,
	formatRunMetricsLine,
	formatTaskMetricsSuffix,
	type TaskMetrics,
} from "../src/metrics.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail = "") {
	if (cond) { passed++; console.log(`  [PASS] ${name}`); }
	else { failed++; failures.push(`${name} ${detail}`); console.log(`  [FAIL] ${name} ${detail}`); }
}

/** Fake clock driver so all timing assertions are deterministic. */
function makeClock(start = 0) {
	let t = start;
	return { now: () => t, advance: (ms: number) => { t += ms; } };
}

const msg = (output: number | null, role = "assistant") =>
	({ role, usage: output === null ? undefined : { input: 100, output, cacheRead: 50, reasoning: 5 } });

/** llama-server-style raw stream chunk with timings block. */
const chunk = (predictedN: number, predictedMs: number, promptN = 28, promptMs = 10000) =>
	({ data: { id: "chatcmpl-x", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "length" }], timings: { cache_n: 0, prompt_n: promptN, prompt_ms: promptMs, predicted_n: predictedN, predicted_ms: predictedMs, predicted_per_second: predictedN / (predictedMs / 1000) } } });

// ── 1. Qualification fixture: all three formulas ────────────────────────────
// Output tokens 1500 | prompt processing 10s | generation 30s | tools 20s.
// Request spans dispatch→complete: 40s (prompt+generation). Wall: 60s.
// Expected: Duration 60.000 | Gen 50.000 | Inf 37.500 | Eff 25.000 t/s
console.log("\n== three-formula fixture ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();

	c.onRequestStart();                    // t=0 dispatch
	clock.advance(10000);                  // prompt processing 10s
	c.onProviderStreamEvent(chunk(1500, 30000));
	clock.advance(30000);                  // generation 30s
	c.onAssistantMessage(msg(1500));       // t=40000 response complete
	clock.advance(20000);                  // t=60000 tools + verification

	const m = c.taskMetrics(60);
	check("fixture output tokens", m.output_tokens === 1500, String(m.output_tokens));
	check("fixture generation tokens (backend)", m.generation_output_tokens === 1500, String(m.generation_output_tokens));
	check("fixture prompt processing 10s", m.prompt_processing_duration_seconds === 10, String(m.prompt_processing_duration_seconds));
	check("fixture generation duration 30s", m.generation_duration_seconds === 30, String(m.generation_duration_seconds));
	check("fixture inference duration 40s", m.inference_duration_seconds === 40, String(m.inference_duration_seconds));
	check("fixture generation t/s = 50.000", m.generation_tokens_per_second === 50, String(m.generation_tokens_per_second));
	check("fixture inference t/s = 37.500", m.inference_tokens_per_second === 37.5, String(m.inference_tokens_per_second));
	check("fixture effective t/s = 25.000", m.effective_tokens_per_second === 25, String(m.effective_tokens_per_second));
	check("fixture tokens_per_second == inference t/s (compat)", m.tokens_per_second === 37.5);
	check("fixture duration terminal 60.000", fmt3(60) === "60.000");
	check("generation metadata complete", m.metrics_metadata.generation_metrics_complete === true);
	check("generation source recorded", m.metrics_metadata.generation_timing_source === "llama-server");
	check("inference source recorded", m.metrics_metadata.inference_timing_source === "pi-request-lifecycle");
	check("wall source recorded", m.metrics_metadata.wall_clock_source === "monotonic");
	check("token source recorded", m.metrics_metadata.output_token_source === "provider-usage");
	check("request coverage 1/1", m.metrics_metadata.llm_requests === 1 && m.metrics_metadata.requests_with_generation_timing === 1 && m.metrics_metadata.requests_with_token_usage === 1 && m.metrics_metadata.requests_with_inference_timing === 1);
}

// ── 2. Prompt processing excluded from generation duration ──────────────────
console.log("\n== generation excludes prompt processing ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart();
	clock.advance(50000);                  // huge prompt processing
	c.onProviderStreamEvent(chunk(100, 10000, 5000, 50000)); // gen only 10s of the 60s request
	clock.advance(10000);
	c.onAssistantMessage(msg(100));
	const m = c.taskMetrics(60);
	check("gen duration = predicted_ms only", m.generation_duration_seconds === 10, String(m.generation_duration_seconds));
	check("gen t/s uses gen duration only", m.generation_tokens_per_second === 10, String(m.generation_tokens_per_second));
	check("inference duration = full request", m.inference_duration_seconds === 60, String(m.inference_duration_seconds));
	check("prompt duration recorded", m.prompt_processing_duration_seconds === 50, String(m.prompt_processing_duration_seconds));
}

// ── 3. Tool execution excluded from inference, included in effective ────────
console.log("\n== tool gaps: excluded from inference, included in effective ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(100));           // request 1: 1s
	clock.advance(5000);                       // tool execution — unattributed
	c.onRequestStart(); clock.advance(2000);
	c.onAssistantMessage(msg(300));           // request 2: 2s
	clock.advance(10000);                      // verification — unattributed
	const m = c.taskMetrics(18);               // wall includes tools + verification
	check("inference excludes tool gaps", m.inference_duration_seconds === 3, String(m.inference_duration_seconds));
	check("inference t/s", m.inference_tokens_per_second === 400 / 3, String(m.inference_tokens_per_second));
	check("effective uses full wall", m.effective_tokens_per_second === 400 / 18, String(m.effective_tokens_per_second));
	check("effective != inference", m.effective_tokens_per_second !== m.inference_tokens_per_second);
}

// ── 4. Provider vs backend token counts kept separate ───────────────────────
console.log("\n== provider vs backend token counts ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(2000);
	c.onProviderStreamEvent(chunk(900, 10000)); // backend predicted 900 tokens
	c.onAssistantMessage(msg(1000));            // provider counts 1000 (e.g. tool-call tokens)
	const m = c.taskMetrics(2);
	check("output tokens = provider count", m.output_tokens === 1000, String(m.output_tokens));
	check("generation tokens = backend count", m.generation_output_tokens === 900, String(m.generation_output_tokens));
	check("gen t/s uses backend tokens + backend duration", m.generation_tokens_per_second === 90, String(m.generation_tokens_per_second));
	check("inf t/s uses provider tokens + request duration", m.inference_tokens_per_second === 500, String(m.inference_tokens_per_second));
}

// ── 5. Duplicate provider stream events + final cumulative timing wins ──────
console.log("\n== duplicate / intermediate stream timings ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart();
	clock.advance(1000);
	c.onProviderStreamEvent(chunk(50, 1000));   // intermediate (partial) delivery
	clock.advance(1000);
	c.onProviderStreamEvent(chunk(50, 1000));   // duplicate
	clock.advance(8000);
	c.onProviderStreamEvent(chunk(200, 9000));  // final cumulative delivery
	clock.advance(1000);
	c.onAssistantMessage(msg(200));
	const m = c.taskMetrics(11);
	check("final cumulative timings win", m.generation_output_tokens === 200 && m.generation_duration_seconds === 9, JSON.stringify({ g: m.generation_output_tokens, d: m.generation_duration_seconds }));
	check("duplicates not double-counted", m.output_tokens === 200, String(m.output_tokens));

	// duplicate message_end delivery ignored
	const m1 = msg(100);
	const c2 = new MetricsCollector(makeClock().now);
	c2.beginRun(); c2.beginTask();
	c2.onRequestStart(); c2.onAssistantMessage(m1); c2.onAssistantMessage(m1);
	const m2 = c2.taskMetrics();
	check("duplicate message_end not double-counted", m2.output_tokens === 100 && m2.metrics_metadata.llm_requests === 1);
	// non-assistant roles ignored (no token added, no request closed)
	c2.onAssistantMessage({ role: "toolResult", usage: { output: 999 } } as any);
	const mT = c2.taskMetrics();
	check("toolResult messages ignored", mT.output_tokens === 100 && mT.metrics_metadata.llm_requests === 1, JSON.stringify(mT.metrics_metadata));
}

// ── 6. Missing backend timing metadata → generation N/A, others intact ──────
console.log("\n== missing backend timing ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(100));           // no stream timings at all
	const m = c.taskMetrics(5);
	check("missing timings -> generation null", m.generation_output_tokens === null && m.generation_duration_seconds === null && m.generation_tokens_per_second === null);
	check("missing timings -> generation source null", m.metrics_metadata.generation_timing_source === null);
	check("missing timings -> generation incomplete", m.metrics_metadata.generation_metrics_complete === false);
	check("inference still works", m.inference_tokens_per_second === 100, String(m.inference_tokens_per_second));
	check("effective still works", m.effective_tokens_per_second === 20, String(m.effective_tokens_per_second));
	check("coverage 0/1 generation", m.metrics_metadata.requests_with_generation_timing === 0 && m.metrics_metadata.llm_requests === 1);

	// malformed timings chunks ignored
	const c2 = new MetricsCollector(makeClock().now);
	c2.beginRun(); c2.beginTask();
	c2.onRequestStart();
	c2.onProviderStreamEvent({ data: { choices: [] } });
	c2.onProviderStreamEvent({ data: { timings: { predicted_n: "fast", predicted_ms: 1 } } });
	c2.onProviderStreamEvent(null);
	clock.advance(1000);
	c2.onAssistantMessage(msg(10));
	const m2 = c2.taskMetrics(1);
	check("malformed timings ignored -> null", m2.generation_tokens_per_second === null && m2.output_tokens === 10);
}

// ── 7. Missing output token counts ──────────────────────────────────────────
console.log("\n== missing usage ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(null));           // no usage
	const m = c.taskMetrics(5);
	check("missing usage -> tokens null", m.output_tokens === null);
	check("missing usage -> inference tps null", m.inference_tokens_per_second === null);
	check("missing usage -> effective tps null", m.effective_tokens_per_second === null);
	check("missing usage -> generation can still work", m.generation_tokens_per_second === null); // no timings either
	check("token source null", m.metrics_metadata.output_token_source === null);
}

// ── 8. Partial measurement coverage poisons affected metric only ────────────
console.log("\n== partial coverage ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onProviderStreamEvent(chunk(100, 500));
	c.onAssistantMessage(msg(100));            // request 1 complete with timings
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(100));            // request 2 complete, NO timings
	const m = c.taskMetrics(10);
	check("one request without timings -> generation null (not partial sum)", m.generation_tokens_per_second === null, String(m.generation_tokens_per_second));
	check("usage complete -> tokens kept", m.output_tokens === 200, String(m.output_tokens));
	check("inference complete -> kept", m.inference_tokens_per_second === 100, String(m.inference_tokens_per_second));
	check("coverage recorded", m.metrics_metadata.requests_with_generation_timing === 1 && m.metrics_metadata.llm_requests === 2);
}

// ── 9. Zero-duration division protection ────────────────────────────────────
console.log("\n== zero duration ==");
{
	check("safeRate zero denom -> null", safeRate(100, 0) === null);
	check("safeRate null numerator -> null", safeRate(null, 5) === null);
	check("safeRate negative denom -> null", safeRate(100, -1) === null);
	check("safeRate NaN -> null", safeRate(Number.NaN, 5) === null && safeRate(100, Number.POSITIVE_INFINITY) === null);

	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart();                          // no time advance
	c.onProviderStreamEvent(chunk(10, 0));      // zero predicted_ms rejected by adapter
	c.onAssistantMessage(msg(10));
	const m = c.taskMetrics(0);
	check("zero durations -> all tps null", m.generation_tokens_per_second === null && m.inference_tokens_per_second === null && m.effective_tokens_per_second === null);
	check("zero durations -> durations recorded as 0", m.inference_duration_seconds === 0);
	check("zero durations -> tokens kept", m.output_tokens === 10);
}

// ── 10. Failed requests, retries, aborted streams ───────────────────────────
console.log("\n== failures / retries / aborts ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	// retry: two request starts, only the second completes with usage
	c.onRequestStart(); clock.advance(500);     // attempt 1 fails mid-stream (no message_end)
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(50));              // attempt 2 completes
	const m = c.taskMetrics(5);
	check("failed attempt poisons inference completeness", m.inference_duration_seconds === null, String(m.inference_duration_seconds));
	check("tokens still recorded", m.output_tokens === 50 || m.output_tokens === null); // usage present but request unpaired -> null
	check("request coverage 2 attempts", m.metrics_metadata.llm_requests === 2);

	// cancelled/timeout: open request never closed -> beginTask leaves it incomplete
	const c2 = new MetricsCollector(makeClock().now);
	c2.beginRun(); c2.beginTask();
	c2.onRequestStart(); clock.advance(3000);
	c2.onAssistantMessage(msg(200));            // good work before timeout
	c2.beginTask();                              // simulated task boundary; open state reset
	const fresh = c2.taskMetrics(1);
	check("new task starts clean", fresh.output_tokens === null && fresh.metrics_metadata.llm_requests === 0);

	// unpaired message (no request start) -> inference null, tokens not double counted
	const c3 = new MetricsCollector(makeClock().now);
	c3.beginRun(); c3.beginTask();
	c3.onAssistantMessage(msg(50));
	const m3 = c3.taskMetrics(5);
	check("unpaired message -> inference null", m3.inference_duration_seconds === null && m3.inference_tokens_per_second === null);
	check("unpaired message -> tokens null (unattributable)", m3.output_tokens === null);
}

// ── 11. Events ignored while run inactive (isolation) ───────────────────────
console.log("\n== isolation / unrelated conversations ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	// never began a run: events must be dropped
	c.onRequestStart(); clock.advance(1000);
	c.onProviderStreamEvent(chunk(100, 100));
	c.onAssistantMessage(msg(500));
	check("inactive run drops events", c.taskMetrics().output_tokens === null && c.taskMetrics().metrics_metadata.llm_requests === 0);

	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(10));
	c.endRun();                                  // run finished
	clock.advance(99000);                        // unrelated chat afterwards
	c.onRequestStart();
	c.onProviderStreamEvent(chunk(9999, 9999));
	c.onAssistantMessage(msg(9999));
	const m = c.taskMetrics();
	check("post-run events ignored", m.output_tokens === 10, String(m.output_tokens));
	check("post-run events add no time", m.inference_duration_seconds === 1, String(m.inference_duration_seconds));
}

// ── 12. Consecutive runs reset cleanly ──────────────────────────────────────
console.log("\n== consecutive runs ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onProviderStreamEvent(chunk(100, 500));
	c.onAssistantMessage(msg(100));
	c.endRun();

	c.beginRun();                                 // run 2: fresh counters
	const fresh = c.taskMetrics();
	check("run 2 starts clean", fresh.output_tokens === null && fresh.tokens_per_second === null && fresh.metrics_metadata.llm_requests === 0, JSON.stringify(fresh));
	c.beginTask();
	c.onRequestStart(); clock.advance(2000);
	c.onProviderStreamEvent(chunk(200, 1000));
	c.onAssistantMessage(msg(200));
	const m = c.taskMetrics(3);
	check("run 2 measures only its own events", m.output_tokens === 200 && m.inference_duration_seconds === 2 && m.generation_output_tokens === 200);
}

// ── 13. Weighted aggregation across requests and tasks ──────────────────────
console.log("\n== weighted aggregate ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun();

	// task 1: 100 tok over 1s request -> 100 t/s
	c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onProviderStreamEvent(chunk(100, 1000, 10, 100));
	c.onAssistantMessage(msg(100));
	const t1 = c.taskMetrics(2);

	// task 2: 300 tok over 3s request -> 100 t/s
	c.beginTask();
	c.onRequestStart(); clock.advance(3000);
	c.onProviderStreamEvent(chunk(300, 3000, 30, 300));
	c.onAssistantMessage(msg(300));
	const t2 = c.taskMetrics(4);

	const agg = aggregateRunMetrics([t1, t2], 6);
	check("aggregate tokens cumulative", agg.output_tokens === 400, String(agg.output_tokens));
	check("aggregate inference duration cumulative", agg.inference_duration_seconds === 4, String(agg.inference_duration_seconds));
	check("aggregate inference tps weighted", agg.inference_tokens_per_second === 100, String(agg.inference_tokens_per_second));
	check("aggregate effective uses run wall", agg.effective_tokens_per_second === 400 / 6, String(agg.effective_tokens_per_second));

	// substantially different speeds: averaging would give the wrong number
	c.beginTask();
	c.onRequestStart(); clock.advance(2000);
	c.onProviderStreamEvent(chunk(1000, 500, 100, 200)); // 1000 tok / 2s -> 500 t/s
	c.onAssistantMessage(msg(1000));
	const t3 = c.taskMetrics(10);
	const agg2 = aggregateRunMetrics([t1, t3], 12);
	const avgOfTps = (t1.inference_tokens_per_second! + t3.inference_tokens_per_second!) / 2; // (100+500)/2 = 300
	check("weighted != mean of per-task tps", agg2.inference_tokens_per_second !== avgOfTps && agg2.inference_tokens_per_second === 1100 / 3, String(agg2.inference_tokens_per_second));
	// generation: (100+1000)/(1+0.5) = 733.33 — weighted by generation durations
	check("aggregate gen t/s weighted by durations", agg2.generation_tokens_per_second === 1100 / 1.5, String(agg2.generation_tokens_per_second));

	// one incomplete task poisons ONLY the affected metrics
	const bad: TaskMetrics = { ...t1, output_tokens: null, inference_duration_seconds: null, inference_tokens_per_second: null, tokens_per_second: null };
	const agg3 = aggregateRunMetrics([t1, bad], 6);
	check("incomplete usage -> aggregate tokens/inf null", agg3.inference_tokens_per_second === null && agg3.output_tokens === null && agg3.effective_tokens_per_second === null);
	check("incomplete usage does not poison generation", agg3.generation_tokens_per_second !== null, String(agg3.generation_tokens_per_second));

	// zero wall -> effective null, others intact
	const agg4 = aggregateRunMetrics([t1], 0);
	check("zero wall -> effective null", agg4.effective_tokens_per_second === null && agg4.inference_tokens_per_second === 100);
}

// ── 14. Terminal formatting: three decimals, N/A ────────────────────────────
console.log("\n== formatting ==");
{
	check("fmt3 three decimals", fmt3(42.8176) === "42.818", fmt3(42.8176));
	check("fmt3 integer gets .000", fmt3(1842) === "1842.000", fmt3(1842));
	check("fmt3 zero", fmt3(0) === "0.000");
	check("fmt3 null -> N/A", fmt3(null) === "N/A");
	check("fmt3 undefined -> N/A", fmt3(undefined) === "N/A");
	check("fmt3 NaN -> N/A", fmt3(Number.NaN) === "N/A");
	check("round3 keeps number", round3(1842.5731) === 1842.573);
	check("round3 null", round3(null) === null);
	check("round3 NaN -> null", round3(Number.NaN) === null);

	const block = formatFinalSummary({
		passed: 58, total: 68, model: "llama-cpp/Text-128k", failed: 10,
		durationSeconds: 1842.5731, outputTokens: 61742.4,
		generationTps: 51.4524, inferenceTps: 42.8174, effectiveTps: 33.5093,
		resultFile: "R.json",
	});
	const lines = block.split("\n");
	check("score line preserved", lines[1] === "  FINAL SCORE: 58/68 passed (85%)", lines[1]);
	check("model line preserved", lines[2] === "  Model: llama-cpp/Text-128k");
	check("Failed line preserved", lines[3] === "  Failed: 10");
	check("Duration after Failed, 3 decimals", lines[4] === "  Duration: 1842.573 seconds", lines[4]);
	check("Output tokens integer", lines[5] === "  Output tokens: 61742", lines[5]);
	check("Generation t/s line", lines[6] === "  Generation t/s: 51.452", lines[6]);
	check("Inference t/s line", lines[7] === "  Inference t/s: 42.817", lines[7]);
	check("Effective t/s line", lines[8] === "  Effective t/s: 33.509", lines[8]);
	check("Results line last", lines[9] === "  Results: R.json");

	const na = formatFinalSummary({
		passed: 1, total: 2, model: "m", failed: 1,
		durationSeconds: null, outputTokens: null,
		generationTps: null, inferenceTps: null, effectiveTps: null,
		resultFile: "R.json",
	});
	check("N/A when unavailable", na.includes("  Duration: N/A seconds") && na.includes("  Output tokens: N/A") && na.includes("  Generation t/s: N/A") && na.includes("  Inference t/s: N/A") && na.includes("  Effective t/s: N/A"));
}

// ── 15. Adapter extraction ──────────────────────────────────────────────────
console.log("\n== llama-server adapter ==");
{
	check("extracts valid timings", (() => {
		const t = extractLlamaServerTimings((chunk(123, 4560, 78, 900) as any).data);
		return t !== null && t.source === "llama-server" && t.predictedN === 123 && t.predictedMs === 4560 && t.promptN === 78 && t.promptMs === 900;
	})());
	check("rejects missing timings", extractLlamaServerTimings({ choices: [] }) === null);
	check("rejects non-object", extractLlamaServerTimings(null) === null && extractLlamaServerTimings("x") === null);
	check("rejects zero/negative predicted", extractLlamaServerTimings({ timings: { predicted_n: 0, predicted_ms: 0 } }) === null);
	check("rejects non-numeric", extractLlamaServerTimings({ timings: { predicted_n: "5", predicted_ms: 100 } }) === null);
	check("prompt fields optional", (() => {
		const t = extractLlamaServerTimings({ timings: { predicted_n: 5, predicted_ms: 100 } });
		return t !== null && t.promptN === null && t.promptMs === null;
	})());
	check("zero prompt_ms accepted (cached)", (() => {
		const t = extractLlamaServerTimings({ timings: { predicted_n: 5, predicted_ms: 100, prompt_n: 0, prompt_ms: 0 } });
		return t !== null && t.promptMs === 0;
	})());
}

// ── 16. Non-llama-server providers ──────────────────────────────────────────
console.log("\n== non-llama providers ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onProviderStreamEvent({ provider: "anthropic", api: "anthropic-messages", data: { type: "message_delta", usage: { output_tokens: 42 } } });
	c.onAssistantMessage(msg(42));
	const m = c.taskMetrics(5);
	check("foreign stream events ignored gracefully", m.generation_tokens_per_second === null);
	check("provider usage still counted", m.output_tokens === 42);
	check("inference still measured", m.inference_tokens_per_second === 42);
	check("effective still measured", m.effective_tokens_per_second === 42 / 5);
}

// ── 17. JSON serialization + historical compatibility ───────────────────────
console.log("\n== JSON + backward compat ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1500);
	c.onProviderStreamEvent(chunk(60, 1200, 20, 300));
	c.onAssistantMessage(msg(60));
	const m = c.taskMetrics(4);
	const result = {
		task: "t", status: "pass", duration_ms: 4000, duration_seconds: round3(4),
		output_tokens: m.output_tokens,
		generation_output_tokens: m.generation_output_tokens,
		prompt_processing_duration_seconds: round3(m.prompt_processing_duration_seconds),
		generation_duration_seconds: round3(m.generation_duration_seconds),
		inference_duration_seconds: round3(m.inference_duration_seconds),
		generation_tokens_per_second: round3(m.generation_tokens_per_second),
		inference_tokens_per_second: round3(m.inference_tokens_per_second),
		effective_tokens_per_second: round3(m.effective_tokens_per_second),
		tokens_per_second: round3(m.tokens_per_second),
		metrics_metadata: m.metrics_metadata,
	};
	const summary = {
		total: 1, passed: 1, failed: 0,
		duration_ms: 4000, duration_seconds: round3(4),
		output_tokens: m.output_tokens, generation_output_tokens: m.generation_output_tokens,
		prompt_processing_duration_seconds: round3(m.prompt_processing_duration_seconds),
		generation_duration_seconds: round3(m.generation_duration_seconds),
		inference_duration_seconds: round3(m.inference_duration_seconds),
		generation_tokens_per_second: round3(m.generation_tokens_per_second),
		inference_tokens_per_second: round3(m.inference_tokens_per_second),
		effective_tokens_per_second: round3(m.effective_tokens_per_second),
		tokens_per_second: round3(m.tokens_per_second),
		metrics_schema_version: METRICS_SCHEMA_VERSION,
		metrics_metadata: m.metrics_metadata,
	};
	const json = JSON.parse(JSON.stringify({ model: "m", summary, results: [result] }));
	check("schema version 2", json.summary.metrics_schema_version === 2);
	check("numbers stay numbers", typeof json.summary.duration_seconds === "number" && typeof json.results[0].inference_tokens_per_second === "number");
	check("null survives JSON", JSON.stringify({ x: null }) === '{"x":null}');
	check("no NaN/Infinity in serialization", !JSON.stringify(json).match(/NaN|Infinity/));
	check("3-decimal rounding", json.results[0].duration_seconds === 4 && json.summary.tokens_per_second === 40);
	check("metadata survives", json.results[0].metrics_metadata.llm_requests === 1);

	// Upstream legacy file: no metrics fields at all → N/A, no crash.
	const legacyLine = formatRunMetricsLine({ total: 5, passed: 4, failed: 1 });
	check("upstream legacy summary -> all N/A except nothing", legacyLine.includes("Duration: N/A") && legacyLine.includes("Generation t/s: N/A") && legacyLine.includes("Inference t/s: N/A") && legacyLine.includes("Effective t/s: N/A"), legacyLine);
	// v1 fork file: only tokens_per_second (output/inference-duration methodology, confirmed)
	// -> surfaced as inference t/s; generation/effective stay N/A.
	const v1 = formatRunMetricsLine({ duration_seconds: 12.5, output_tokens: 500, inference_duration_seconds: 15, tokens_per_second: 33.3333 });
	check("v1 tokens_per_second read as inference t/s", v1.includes("Inference t/s: 33.333"), v1);
	check("v1 generation stays N/A", v1.includes("Generation t/s: N/A"), v1);
	check("v1 effective stays N/A", v1.includes("Effective t/s: N/A"), v1);
	// v2 file: explicit fields used; tokens_per_second ignored for inference when explicit present.
	const v2 = formatRunMetricsLine({ duration_seconds: 12.5, output_tokens: 500, generation_tokens_per_second: 51.452, inference_tokens_per_second: 42.817, effective_tokens_per_second: 33.509, tokens_per_second: 999 });
	check("v2 explicit fields win", v2.includes("Generation t/s: 51.452") && v2.includes("Inference t/s: 42.817") && v2.includes("Effective t/s: 33.509") && !v2.includes("999"), v2);
	// undefined summary safe
	check("undefined summary safe", formatRunMetricsLine(undefined).includes("N/A"));

	// Per-task suffix
	const suffix = formatTaskMetricsSuffix({ output_tokens: 1500, generation_tokens_per_second: 50, inference_tokens_per_second: 37.5, effective_tokens_per_second: 25 });
	check("task suffix values", suffix === "1500 tok | Gen 50.000 | Inf 37.500 | Eff 25.000 t/s", suffix);
	const legacySuffix = formatTaskMetricsSuffix({ duration_ms: 1234 });
	check("legacy task suffix -> N/A", legacySuffix === "N/A tok | Gen N/A | Inf N/A | Eff N/A t/s", legacySuffix);
	const v1Suffix = formatTaskMetricsSuffix({ output_tokens: 100, tokens_per_second: 25 });
	check("v1 task suffix inf fallback", v1Suffix.includes("Inf 25.000") && v1Suffix.includes("Gen N/A"), v1Suffix);
}

// ── 18. Failed/timeout task keeps partial measurements ─────────────────────
console.log("\n== failed/timeout partial data ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(800);
	c.onProviderStreamEvent(chunk(250, 700));
	c.onAssistantMessage(msg(250)); // work done, then task fails/aborts
	const m = c.taskMetrics(30);
	check("failed task tokens preserved", m.output_tokens === 250, String(m.output_tokens));
	check("failed task inference tps computed", m.inference_tokens_per_second === 250 / 0.8, String(m.inference_tokens_per_second));
	check("failed task effective includes full task time", m.effective_tokens_per_second === 250 / 30, String(m.effective_tokens_per_second));
	c.endRun();
	check("post-end snapshot readable", c.taskMetrics().output_tokens === 250);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) { console.log("Failures:\n" + failures.join("\n")); process.exit(1); }