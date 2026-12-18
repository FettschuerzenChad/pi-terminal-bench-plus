/**
 * Deterministic regression tests for benchmark duration + token throughput
 * metrics. No LLM, no Pi runtime — fake clock + synthetic events only.
 *
 * Run: node --experimental-strip-types tests/metrics-tests.ts
 */
import {
	MetricsCollector,
	aggregateRunMetrics,
	fmt3,
	round3,
	formatFinalSummary,
	formatRunMetricsLine,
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

// ── 1. Formatting: exactly three decimals, N/A for null ─────────────────────
console.log("\n== formatting ==");
check("fmt3 three decimals", fmt3(42.8176) === "42.818", fmt3(42.8176));
check("fmt3 integer gets .000", fmt3(1842) === "1842.000", fmt3(1842));
check("fmt3 zero", fmt3(0) === "0.000");
check("fmt3 null -> N/A", fmt3(null) === "N/A");
check("fmt3 undefined -> N/A", fmt3(undefined) === "N/A");
check("round3 keeps number", round3(1842.5731) === 1842.573);
check("round3 null", round3(null) === null);

// ── 2. Final summary: line placement + decimals ─────────────────────────────
console.log("\n== final summary layout ==");
{
	const block = formatFinalSummary({
		passed: 58, total: 68, model: "llama-cpp/Text-128k", failed: 10,
		durationSeconds: 1842.5731, tokensPerSecond: 42.8174, resultFile: "R.json",
	});
	const lines = block.split("\n");
	check("Duration line directly after Failed", lines[3].startsWith("  Failed:") && lines[4].startsWith("  Duration:"));
	check("Token/seconds between Duration and Results", lines[5].startsWith("  Token/seconds:") && lines[6].startsWith("  Results:"));
	check("Duration 3 decimals + 'seconds' suffix", lines[4] === "  Duration: 1842.573 seconds", lines[4]);
	check("Token/seconds 3 decimals", lines[5] === "  Token/seconds: 42.817", lines[5]);
	check("score line preserved", lines[1] === "  FINAL SCORE: 58/68 passed (85%)", lines[1]);

	const na = formatFinalSummary({
		passed: 1, total: 2, model: "m", failed: 1,
		durationSeconds: null, tokensPerSecond: null, resultFile: "R.json",
	});
	check("N/A when unavailable", na.includes("  Duration: N/A seconds") && na.includes("  Token/seconds: N/A"));
}

// ── 3. Single task: multiple LLM requests, usage from provider ──────────────
console.log("\n== single task, multiple requests ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun();
	c.beginTask();

	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(100));           // request 1: 100 tokens / 1s
	c.onRequestStart(); clock.advance(2000);
	c.onAssistantMessage(msg(300));           // request 2: 300 tokens / 2s
	// tool execution gap must NOT count toward inference time:
	clock.advance(5000);                       // no request started -> unattributed

	const m = c.taskMetrics();
	check("tokens summed across requests", m.output_tokens === 400, String(m.output_tokens));
	check("inference excludes tool gaps", m.inference_duration_seconds === 3, String(m.inference_duration_seconds));
	check("tps = cumulative tokens / cumulative duration", m.tokens_per_second === 400 / 3);
}

// ── 4. Duplicate event prevention ────────────────────────────────────────────
console.log("\n== duplicate prevention ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	const m1 = msg(100);
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(m1);
	c.onAssistantMessage(m1);                  // same message object again
	const m2 = c.taskMetrics();
	check("duplicate message not double-counted", m2.output_tokens === 100, String(m2.output_tokens));
	check("duplicate does not add time", m2.inference_duration_seconds === 1, String(m2.inference_duration_seconds));
	// non-assistant roles ignored
	c.onRequestStart(); clock.advance(500);
	c.onAssistantMessage({ role: "toolResult", usage: { output: 999 } } as any);
	check("toolResult messages ignored", c.taskMetrics().output_tokens === 100);
}

// ── 5. Missing usage metadata / unpaired timing -> null ─────────────────────
console.log("\n== missing data -> null ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(null));           // no usage
	const m = c.taskMetrics();
	check("missing usage -> tokens null", m.output_tokens === null);
	check("missing usage -> tps null", m.tokens_per_second === null);

	// assistant message without request-start timestamp
	const c2 = new MetricsCollector(makeClock().now);
	c2.beginRun(); c2.beginTask();
	c2.onAssistantMessage(msg(50));            // no onRequestStart
	const m2 = c2.taskMetrics();
	check("unpaired message -> inference null", m2.inference_duration_seconds === null, String(m2.inference_duration_seconds));
	check("unpaired message -> tps null", m2.tokens_per_second === null);
}

// ── 6. Zero inference duration -> tps null ──────────────────────────────────
console.log("\n== zero duration ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart();                          // no time advance
	c.onAssistantMessage(msg(10));
	const m = c.taskMetrics();
	check("zero duration -> tps null", m.tokens_per_second === null);
	check("zero duration -> tokens kept", m.output_tokens === 10);
	check("zero duration -> inference 0", m.inference_duration_seconds === 0);
}

// ── 7. Events ignored while run inactive (isolation) ────────────────────────
console.log("\n== isolation / unrelated conversations ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	// never began a run: events must be dropped
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(500));
	check("inactive run drops events", c.taskMetrics().output_tokens === 0 && c.taskMetrics().tokens_per_second === null);

	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000);
	c.onAssistantMessage(msg(10));
	c.endRun();                                  // run finished
	clock.advance(99000);                        // unrelated chat afterwards
	c.onRequestStart();
	c.onAssistantMessage(msg(9999));
	const m = c.taskMetrics();
	check("post-run events ignored", m.output_tokens === 10, String(m.output_tokens));
	check("post-run events add no time", m.inference_duration_seconds === 1, String(m.inference_duration_seconds));
}

// ── 8. Multiple tasks + weighted aggregate (never average of tps) ───────────
console.log("\n== weighted aggregate ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun();

	c.beginTask();
	c.onRequestStart(); clock.advance(1000); c.onAssistantMessage(msg(100));  // 100 tok / 1s -> 100 tps
	const t1 = c.taskMetrics();
	c.beginTask();
	c.onRequestStart(); clock.advance(3000); c.onAssistantMessage(msg(300));  // 300 tok / 3s -> 100 tps
	const t2 = c.taskMetrics();

	const agg = aggregateRunMetrics([t1, t2]);
	check("aggregate tokens cumulative", agg.output_tokens === 400, String(agg.output_tokens));
	check("aggregate duration cumulative", agg.inference_duration_seconds === 4, String(agg.inference_duration_seconds));
	check("aggregate tps weighted not averaged", agg.tokens_per_second === 100, String(agg.tokens_per_second));

	// differing rates: averaging would give the wrong number
	c.beginTask();
	c.onRequestStart(); clock.advance(2000); c.onAssistantMessage(msg(1000)); // 1000 tok / 2s -> 500 tps
	const t3 = c.taskMetrics();
	const agg2 = aggregateRunMetrics([t1, t3]);
	const avgOfTps = (t1.tokens_per_second! + t3.tokens_per_second!) / 2; // (100+500)/2 = 300
	check("weighted != mean of per-task tps", agg2.tokens_per_second !== avgOfTps && agg2.tokens_per_second === 1100 / 3, String(agg2.tokens_per_second));

	// one incomplete task poisons the aggregate
	const bad: TaskMetrics = { output_tokens: null, inference_duration_seconds: null, tokens_per_second: null };
	const agg3 = aggregateRunMetrics([t1, bad]);
	check("incomplete task -> aggregate null", agg3.tokens_per_second === null && agg3.output_tokens === null);
}

// ── 9. Consecutive runs reset cleanly ───────────────────────────────────────
console.log("\n== consecutive runs ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1000); c.onAssistantMessage(msg(100));
	c.endRun();

	c.beginRun();                                 // run 2: fresh counters
	const fresh = c.taskMetrics();
	check("run 2 starts clean", fresh.output_tokens === 0 && fresh.tokens_per_second === null, JSON.stringify(fresh));
	c.beginTask();
	c.onRequestStart(); clock.advance(2000); c.onAssistantMessage(msg(200));
	const m = c.taskMetrics();
	check("run 2 measures only its own events", m.output_tokens === 200 && m.inference_duration_seconds === 2, JSON.stringify(m));
}

// ── 10. JSON serialization shape + backward compatibility ──────────────────
console.log("\n== JSON + backward compat ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(1500); c.onAssistantMessage(msg(60));
	const m = c.taskMetrics();
	const result = {
		task: "t", status: "pass", duration_ms: 4000, duration_seconds: round3(4),
		output_tokens: m.output_tokens, inference_duration_seconds: round3(m.inference_duration_seconds),
		tokens_per_second: round3(m.tokens_per_second),
	};
	const summary = { total: 1, passed: 1, failed: 0, duration_ms: 4000, duration_seconds: round3(4), output_tokens: 60, inference_duration_seconds: round3(1.5), tokens_per_second: round3(40) };
	const json = JSON.parse(JSON.stringify({ model: "m", summary, results: [result] }));
	check("numbers stay numbers", typeof json.summary.duration_seconds === "number" && typeof json.results[0].tokens_per_second === "number");
	check("null survives JSON", JSON.stringify({ x: null }) === '{"x":null}');
	check("3-decimal rounding", json.results[0].duration_seconds === 4 && json.summary.tokens_per_second === 40);

	// Legacy file without new fields: formatter must yield N/A, not crash.
	const legacy = formatRunMetricsLine({ total: 5, passed: 4, failed: 1 });
	check("legacy summary -> N/A", legacy === "Duration: N/As, Token/seconds: N/A", legacy);
	const legacyTask = { task: "t", status: "pass", duration_ms: 1234 } as any;
	check("legacy task lacks new fields", legacyTask.duration_seconds === undefined && legacyTask.tokens_per_second === undefined);
	// New-style summary line renders values.
	const modern = formatRunMetricsLine({ duration_seconds: 12.5, tokens_per_second: 33.3333 });
	check("modern summary line", modern === "Duration: 12.500s, Token/seconds: 33.333", modern);
}

// ── 11. Failed/timeout task keeps partial measurements ─────────────────────
console.log("\n== failed/timeout partial data ==");
{
	const clock = makeClock();
	const c = new MetricsCollector(clock.now);
	c.beginRun(); c.beginTask();
	c.onRequestStart(); clock.advance(800); c.onAssistantMessage(msg(250)); // work done, then task fails
	const m = c.taskMetrics();
	check("failed task tokens preserved", m.output_tokens === 250, String(m.output_tokens));
	check("failed task tps computed", m.tokens_per_second === 250 / 0.8, String(m.tokens_per_second));
	// aborted run: endRun after partial collection keeps values readable
	c.endRun();
	check("post-end snapshot readable", c.taskMetrics().output_tokens === 250);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) { console.log("Failures:\n" + failures.join("\n")); process.exit(1); }