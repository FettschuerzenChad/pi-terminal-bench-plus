import { mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	WORKDIR_PREFIX,
	createBenchWorkspace,
	isOwnedWorkDir,
	resolveBash,
	bashVersion,
	detectPython,
	runTracked,
	killProcessTree,
	killProcessesInDir,
	killStrayBenchProcesses,
	snapshotDir,
	diffSnapshots,
	buildVerifyCommand,
	runPythonCode,
	type BashInfo,
	type PythonInfo,
} from "./platform.ts";
import {
	METRICS_SCHEMA_VERSION,
	MetricsCollector,
	aggregateRunMetrics,
	formatFinalSummary,
	formatRunMetricsLine,
	formatTaskMetricsSuffix,
	round3,
	type TaskMetrics,
} from "./metrics.ts";

const PACKAGE_DIR = path.resolve(__dirname, "..");
const TASKS_DIR = path.join(PACKAGE_DIR, "tasks");
// HOME is unset on native Windows; USERPROFILE is the equivalent.
const STATE_DIR = path.join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".pi", "agent", "pi-terminal-bench");
const RESULTS_DIR = path.join(STATE_DIR, "results");
// Metrics snapshot of the most recent benchmark run, consumed by /bench-doctor
// to distinguish VERIFIED backend timing support from runtime-dependent
// support. Best-effort; never blocks a run.
const LAST_RUN_METRICS_FILE = path.join(STATE_DIR, "last-run-metrics.json");
const STATUS_KEY = "terminal-bench";

// All benchmark workspaces are named with this prefix so cleanup can target
// only directories we created. Created with fs.mkdtempSync (native) instead
// of shell `mktemp`, whose `-t` semantics differ across BSD/GNU/Git Bash.
const VERIFY_TIMEOUT_MS = 30000;

interface TaskDef {
	name: string;
	description: string;
	dataset?: string;
	instruction: string;
	setup_files: Record<string, string>;
	verify: string;
	timeout: number;
	tags: string[];
}

interface TaskResult {
	task: string;
	status: "pass" | "fail" | "error" | "timeout";
	duration_ms: number;
	verify_output: string;
	model: string;
	timestamp: string;
	// Metrics schema v2 (null when unavailable; legacy JSON files simply lack them).
	duration_seconds?: number | null;
	output_tokens?: number | null;
	generation_output_tokens?: number | null;
	prompt_processing_duration_seconds?: number | null;
	generation_duration_seconds?: number | null;
	inference_duration_seconds?: number | null;
	generation_tokens_per_second?: number | null;
	inference_tokens_per_second?: number | null;
	effective_tokens_per_second?: number | null;
	/** Backward-compatible alias of inference_tokens_per_second (retained meaning). */
	tokens_per_second?: number | null;
	metrics_metadata?: unknown;
}

// Category definitions
const CATEGORIES: { key: string; label: string; desc: string; match: (t: TaskDef) => boolean }[] = [
	{ key: "quixbugs", label: "QuixBugs", desc: "Single-line Python bug fixes", match: (t) => t.name.startsWith("quixbugs-") },
	{ key: "hard", label: "Hard", desc: "Multi-step coding challenges", match: (t) => t.name.startsWith("hard-") },
	{ key: "long-context", label: "Long Context", desc: "Large codebase / multi-file tasks", match: (t) => t.name.startsWith("long-context-") },
	{ key: "codegen", label: "Code Generation", desc: "Build programs from a spec", match: (t) => t.name.startsWith("codegen-") },
	{ key: "perf", label: "Performance", desc: "Optimize slow code", match: (t) => t.name.startsWith("perf-") },
	{ key: "security", label: "Security", desc: "Find and fix vulnerabilities", match: (t) => t.name.startsWith("security-") },
];

function loadTask(name: string): TaskDef | null {
	const candidates = [
		path.join(TASKS_DIR, `${name}.json`),
		path.join(TASKS_DIR, name),
	];
	for (const p of candidates) {
		if (existsSync(p)) {
			return JSON.parse(readFileSync(p, "utf-8"));
		}
	}
	return null;
}

function listTasks(filter?: string): TaskDef[] {
	if (!existsSync(TASKS_DIR)) return [];
	const files = readdirSync(TASKS_DIR).filter((f) => f.endsWith(".json")).sort();
	const tasks: TaskDef[] = [];
	for (const file of files) {
		const task: TaskDef = JSON.parse(readFileSync(path.join(TASKS_DIR, file), "utf-8"));
		if (filter) {
			const q = filter.toLowerCase();
			if (
				task.name.toLowerCase().includes(q) ||
				(task.dataset ?? "").toLowerCase().includes(q) ||
				task.tags.some((t) => t.toLowerCase().includes(q))
			) {
				tasks.push(task);
			}
		} else {
			tasks.push(task);
		}
	}
	return tasks;
}

function getAllTasks(): TaskDef[] {
	return listTasks();
}

function formatCategorySummary(): string {
	const all = getAllTasks();
	const lines: string[] = [];
	for (const cat of CATEGORIES) {
		const count = all.filter(cat.match).length;
		if (count > 0) {
			lines.push(`  ${cat.key} (${count}) — ${cat.desc}`);
		}
	}
	const categorized = all.filter((t) => CATEGORIES.some((c) => c.match(t)));
	const uncategorized = all.length - categorized.length;
	if (uncategorized > 0) {
		lines.push(`  other (${uncategorized}) — Uncategorized tasks`);
	}
	return `${all.length} tasks in ${CATEGORIES.length} categories:\n${lines.join("\n")}\n\nRun a category:  /bench-run quixbugs\nRun a single task:  /bench-run quixbugs-python-flatten\nRun everything:  /bench-run all`;
}

// ── Cleanup helpers ──────────────────────────────────────────────────────────

/** Workspaces currently owned by a running task. Swept on session shutdown. */
const activeWorkDirs = new Set<string>();

function registerWorkDir(dir: string): void {
	if (!isOwnedWorkDir(dir)) return;
	activeWorkDirs.add(dir);
	try {
		mkdirSync(STATE_DIR, { recursive: true });
		appendFileSync(path.join(STATE_DIR, "active-workdirs.txt"), dir + "\n");
	} catch {
		// Best-effort; registry is a recovery aid, not a correctness invariant.
	}
}

function unregisterWorkDir(dir: string): void {
	activeWorkDirs.delete(dir);
	try {
		const registry = path.join(STATE_DIR, "active-workdirs.txt");
		if (!existsSync(registry)) return;
		const remaining = readFileSync(registry, "utf-8")
			.split("\n")
			.filter((line) => line && line !== dir);
		writeFileSync(registry, remaining.length ? remaining.join("\n") + "\n" : "");
	} catch {
		// Best-effort
	}
}

/** Read the persisted registry — used to recover orphans from crashed sessions. */
function readRegistry(): string[] {
	try {
		const registry = path.join(STATE_DIR, "active-workdirs.txt");
		if (!existsSync(registry)) return [];
		return readFileSync(registry, "utf-8")
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && isOwnedWorkDir(l));
	} catch {
		return [];
	}
}

/** Remove a temp workspace directory and drop it from the registry. */
function cleanupWorkDir(dir: string): void {
	unregisterWorkDir(dir);
	// Only delete directories we own. The prefix guard is the single rule —
	// we will never recursively delete a path without `pi-bench.` in its basename.
	if (!isOwnedWorkDir(dir)) return;
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	} catch {
		// Best-effort cleanup
	}
}

export default function terminalBench(pi: ExtensionAPI) {
	mkdirSync(RESULTS_DIR, { recursive: true });

	// ── Benchmark metrics collection ────────────────────────────────────────
	// One collector, subscribed ONCE at extension load — subscriptions never
	// accumulate across runs. The collector is inactive between runs, so
	// unrelated Pi conversations cannot contaminate benchmark measurements.
	const collector = new MetricsCollector();
	pi.on("before_provider_request", () => {
		collector.onRequestStart();
	});
	pi.on("message_end", async (event: any) => {
		collector.onAssistantMessage(event.message);
	});
	// Raw parsed provider stream events: the llama-server adapter extracts the
	// authoritative `timings` block (predicted_n/predicted_ms, prompt_n/prompt_ms)
	// from the final chunk of each response. Provider-independent — chunks from
	// other providers simply match no adapter and are ignored.
	pi.on("provider_stream_event", async (event: any) => {
		collector.onProviderStreamEvent(event);
	});

	// ── /bench-list ──────────────────────────────────────────────────────
	pi.registerCommand("bench-list", {
		description: "List available benchmark tasks. No args = category summary. Pass a category or filter to see individual tasks.",
		handler: async (args, ctx) => {
			const filter = args.trim() || undefined;
			if (!filter) {
				ctx.ui.notify(formatCategorySummary(), "info");
				return;
			}
			const tasks = listTasks(filter);
			if (tasks.length === 0) {
				ctx.ui.notify(`No tasks found matching '${filter}'`, "warning");
				return;
			}
			const lines = tasks.map((t) => `  ${t.name}  (${t.tags.join(", ")})`);
			ctx.ui.notify(`${tasks.length} tasks matching '${filter}':\n${lines.join("\n")}`, "info");
		},
	});

	// ── /bench-run ───────────────────────────────────────────────────────
	pi.registerCommand("bench-run", {
		description: "Run benchmark tasks. Usage: /bench-run <task|category|all> [...more tasks] [provider/model]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length === 0) {
				ctx.ui.notify(
					`Usage: /bench-run <task|category|all> [...more tasks] [provider/model]\n\n${formatCategorySummary()}`,
					"warning",
				);
				return;
			}

			// Separate targets from model (model contains '/')
			const targets: string[] = [];
			let requestedModel = "";
			for (const part of parts) {
				if (part.includes("/")) {
					requestedModel = part;
				} else {
					targets.push(part);
				}
			}

			const activeModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
			const selectedModel = requestedModel || activeModel;

			if (!selectedModel) {
				ctx.ui.notify("No model specified and no active model. Pass provider/model or select one in Pi.", "error");
				return;
			}

			// The runner executes in the CURRENT session — it cannot switch models
			// mid-session. If the requested model differs from the active one, say
			// so explicitly and report the model actually used.
			let effectiveModel = activeModel || requestedModel;
			if (requestedModel && activeModel && requestedModel !== activeModel) {
				ctx.ui.notify(
					`WARNING: requested model '${requestedModel}' is not the active session model.\nRunning with active model '${activeModel}'. Switch models in Pi, then re-run.`,
					"warning",
				);
				effectiveModel = activeModel;
			}

			// Resolve targets to task list — supports multiple task names, categories, or "all"
			let tasks: TaskDef[] = [];
			let runLabel: string = targets.join(" ");

			if (targets.length === 1 && targets[0]!.toLowerCase() === "all") {
				tasks = getAllTasks();
				runLabel = "all";
			} else {
				for (const target of targets) {
					// Try exact task match first
					const exactTask = loadTask(target);
					if (exactTask) {
						// Avoid duplicates
						if (!tasks.some((t) => t.name === exactTask.name)) {
							tasks.push(exactTask);
						}
					} else {
						// Try as category/filter
						const matched = listTasks(target);
						for (const t of matched) {
							if (!tasks.some((existing) => existing.name === t.name)) {
								tasks.push(t);
							}
						}
					}
				}
			}

			if (tasks.length === 0) {
				ctx.ui.notify(`No tasks found matching '${runLabel}'. Use /bench-list to see available tasks and categories.`, "error");
				return;
			}

			// Blocking prerequisites, checked once up front.
			const bash = resolveBash();
			if (!bash) {
				ctx.ui.notify("No bash shell found (need Git Bash on Windows, /bin/bash on unix). Set BENCH_BASH to override.", "error");
				return;
			}
			const python = detectPython();
			if (!python) {
				ctx.ui.notify(
					"No functional Python 3.10+ interpreter found.\n" +
					"Tried: BENCH_PYTHON env, active conda (CONDA_PREFIX), py -3, python/python3 on PATH, common install dirs.\n" +
					"Set BENCH_PYTHON to an explicit interpreter path if auto-discovery misses it.",
					"error",
				);
				return;
			}

			const results: TaskResult[] = [];
			let passed = 0;
			let failed = 0;
			const total = tasks.length;
			const isBatch = total > 1;

			if (isBatch) {
				ctx.ui.notify(
					`Running ${total} tasks [${runLabel}] with ${effectiveModel}\npython: ${python.exe} (${python.version}, ${python.source})\nbash: ${bash.exe}\n${"═".repeat(60)}`,
					"info",
				);
				ctx.ui.setStatus(STATUS_KEY, `bench: 0/${total} passed | starting...`);
			}

			// Wall-clock benchmark timing: monotonic, starts immediately before
			// the first task (workspace prep, inference, tool execution,
			// verification, cleanup and inter-task gaps all included). Time
			// waiting before the run started is excluded.
			const benchStart = performance.now();
			collector.beginRun();
			const perTaskMetrics: TaskMetrics[] = [];

			for (let i = 0; i < total; i++) {
				const task = tasks[i]!;
				const progress = isBatch ? `[${i + 1}/${total}] ` : "";

				// ── Task header ──
				ctx.ui.notify(
					`\n${"═".repeat(60)}\n${progress}TASK: ${task.name}\n${task.description}\n${"═".repeat(60)}`,
					"info",
				);

				if (isBatch) {
					ctx.ui.setStatus(STATUS_KEY, `bench: ${passed}/${i} passed | running ${task.name} (${i + 1}/${total})`);
				}

				const { result, metrics } = await runSingleTask(pi, ctx, task, effectiveModel, bash, python, collector);
				results.push(result);
				perTaskMetrics.push(metrics);

				if (result.status === "pass") {
					passed++;
				} else {
					failed++;
				}

				// ── Assessment block — clearly separated from agent output ──
				const dur = result.duration_ms < 1000 ? `${result.duration_ms}ms` : `${Math.round(result.duration_ms / 1000)}s`;
				const border = result.status === "pass" ? "=" : "!";
				const line = border.repeat(60);

				let assessment = `\n${line}\n`;
				if (result.status === "pass") {
					assessment += `  PASS  ${task.name}  (${dur})`;
				} else if (result.status === "timeout") {
					assessment += `  TIMEOUT  ${task.name}  (${dur})`;
				} else {
					assessment += `  FAIL  ${task.name}  (${dur})`;
				}

				// Show verification output (test results)
				// Per-task throughput line (N/A when measurements unavailable).
				assessment += `\n\n  Metrics: ${formatTaskMetricsSuffix(result as unknown as Record<string, unknown>)}`;

				if (result.verify_output) {
					assessment += `\n\n  Verification:\n`;
					for (const vline of result.verify_output.split("\n").slice(0, 15)) {
						assessment += `    ${vline}\n`;
					}
				}

				if (isBatch) {
					assessment += `\n  Score: ${passed} passed, ${failed} failed out of ${i + 1} completed (${total - i - 1} remaining)`;
				}
				assessment += `\n${line}`;

				ctx.ui.notify(assessment, result.status === "pass" ? "info" : "error");

				// Update live scoreboard in status bar
				if (isBatch) {
					const pct = Math.round((passed / (i + 1)) * 100);
					ctx.ui.setStatus(STATUS_KEY, `bench: ${passed}/${i + 1} passed (${pct}%) | ${total - i - 1} remaining`);
				}

				// Check if user aborted
				if (ctx.signal?.aborted) {
					ctx.ui.notify("Benchmark aborted by user.", "warning");
					break;
				}
			}

			collector.endRun();
			// Stop timing after the final task's cleanup (or after the abort break).
			// performance.now() is a monotonic high-resolution clock.
			const benchDurationMs = performance.now() - benchStart;
			const agg = aggregateRunMetrics(perTaskMetrics, benchDurationMs / 1000);

			// Persist a metrics snapshot for /bench-doctor capability reporting
			// (single-task runs included). Best-effort — never blocks the run.
			try {
				mkdirSync(STATE_DIR, { recursive: true });
				writeFileSync(LAST_RUN_METRICS_FILE, JSON.stringify({
					model: effectiveModel,
					timestamp: new Date().toISOString(),
					runLabel,
					taskCount: total,
					metrics: agg,
				}, null, 2));
			} catch { /* best-effort */ }

			if (isBatch) {
				ctx.ui.setStatus(STATUS_KEY, undefined);

				const ts = new Date().toISOString().replace(/[:.]/g, "-");
				const resultFile = path.join(RESULTS_DIR, `run-${ts}.json`);
				writeFileSync(resultFile, JSON.stringify({
					model: effectiveModel,
					filter: runLabel,
					timestamp: new Date().toISOString(),
					summary: {
						total, passed, failed,
						duration_ms: Math.round(benchDurationMs),
						duration_seconds: round3(benchDurationMs / 1000),
						output_tokens: agg.output_tokens,
						generation_output_tokens: agg.generation_output_tokens,
						prompt_processing_duration_seconds: round3(agg.prompt_processing_duration_seconds),
						generation_duration_seconds: round3(agg.generation_duration_seconds),
						inference_duration_seconds: round3(agg.inference_duration_seconds),
						generation_tokens_per_second: round3(agg.generation_tokens_per_second),
						inference_tokens_per_second: round3(agg.inference_tokens_per_second),
						effective_tokens_per_second: round3(agg.effective_tokens_per_second),
						// Backward compatibility: same value/meaning as before (inference tps).
						tokens_per_second: round3(agg.tokens_per_second),
						metrics_schema_version: METRICS_SCHEMA_VERSION,
						metrics_metadata: agg.metrics_metadata,
					},
					results,
				}, null, 2));

				ctx.ui.notify(
					"\n" + formatFinalSummary({
						passed, total, model: effectiveModel, failed,
						durationSeconds: benchDurationMs / 1000,
						outputTokens: agg.output_tokens,
						generationTps: agg.generation_tokens_per_second,
						inferenceTps: agg.inference_tokens_per_second,
						effectiveTps: agg.effective_tokens_per_second,
						resultFile,
					}),
					failed === 0 ? "info" : "error",
				);
			}
		},
	});

	// ── /bench-doctor ────────────────────────────────────────────────────
	pi.registerCommand("bench-doctor", {
		description: "Check prerequisites for running benchmarks.",
		handler: async (_args, ctx) => {
			const report = await runDoctorChecks(ctx);
			ctx.ui.notify(report.text, report.blocking > 0 ? "error" : report.warnings > 0 ? "warning" : "info");
		},
	});

	// ── /bench-results ───────────────────────────────────────────────────
	pi.registerCommand("bench-results", {
		description: "Show benchmark results. No args = summary of recent runs. Pass index (1-10) for detailed breakdown.",
		handler: async (args, ctx) => {
			if (!existsSync(RESULTS_DIR)) {
				ctx.ui.notify("No results yet. Run /bench-run first.", "info");
				return;
			}
			const files = readdirSync(RESULTS_DIR)
				.filter((f) => f.endsWith(".json"))
				.sort()
				.reverse()
				.slice(0, 10);

			if (files.length === 0) {
				ctx.ui.notify("No results yet.", "info");
				return;
			}

			const runIndex = parseInt(args.trim(), 10);

			if (!isNaN(runIndex) && runIndex >= 1 && runIndex <= files.length) {
				const data = JSON.parse(readFileSync(path.join(RESULTS_DIR, files[runIndex - 1]!), "utf-8"));
				const s = data.summary;
				// Legacy result files lack the metrics fields → rendered as N/A.
				const header = `${data.model} — ${s.passed}/${s.total} passed (${Math.round((s.passed / s.total) * 100)}%)\n${data.timestamp}\n${data.filter ? `Filter: ${data.filter}` : "All tasks"}\n${formatRunMetricsLine(s)}\n`;

				const passedTasks: string[] = [];
				const failedTasks: string[] = [];

				for (const r of data.results) {
					const tag = r.status === "pass" ? "PASS" : r.status === "timeout" ? "TIME" : "FAIL";
					const dur = r.duration_ms < 1000 ? `${r.duration_ms}ms` : `${Math.round(r.duration_ms / 1000)}s`;
					// Per-task throughput suffix; legacy files lack metrics fields → N/A.
					const line = `  [${tag}] ${r.task} (${dur}) — ${formatTaskMetricsSuffix(r as unknown as Record<string, unknown>)}`;

					if (r.status === "pass") {
						passedTasks.push(line);
					} else {
						const reason = r.verify_output ? ` — ${r.verify_output.split("\n")[0]?.slice(0, 80)}` : "";
						failedTasks.push(`${line}${reason}`);
					}
				}

				let output = header;
				if (failedTasks.length > 0) {
					output += `\nFailed (${failedTasks.length}):\n${failedTasks.join("\n")}`;
				}
				if (passedTasks.length > 0) {
					output += `\nPassed (${passedTasks.length}):\n${passedTasks.join("\n")}`;
				}

				ctx.ui.notify(output, failedTasks.length > 0 ? "error" : "info");
			} else {
				const lines: string[] = [];
				for (let i = 0; i < files.length; i++) {
					const data = JSON.parse(readFileSync(path.join(RESULTS_DIR, files[i]!), "utf-8"));
					const s = data.summary;
					const pct = Math.round((s.passed / s.total) * 100);
					const filter = data.filter ? ` [${data.filter}]` : "";
					lines.push(`  ${i + 1}. ${data.model}${filter} — ${s.passed}/${s.total} (${pct}%) — ${data.timestamp} — ${formatRunMetricsLine(s)}`);
				}
				ctx.ui.notify(`Recent runs (use /bench-results <N> for details):\n${lines.join("\n")}`, "info");
			}
		},
	});

	// ── /bench-cleanup ──────────────────────────────────────────────────
	pi.registerCommand("bench-cleanup", {
		description: "Find and kill any stray benchmark processes running under pi-bench.* workspaces (leftovers from aborted tasks or crashed sessions).",
		handler: async (_args, ctx) => {
			// Sweep per-workspace first — this is the narrowest scope.
			// Dirs come from (a) the in-memory set and (b) the persisted registry,
			// so crashed-session leftovers are recovered.
			const registryDirs = readRegistry();
			const allDirs = Array.from(new Set([...activeWorkDirs, ...registryDirs])).filter(isOwnedWorkDir);
			const perDirReports: string[] = [];
			for (const dir of allDirs) {
				await killProcessesInDir(dir).catch(() => {});
				cleanupWorkDir(dir);
				perDirReports.push(`  swept ${dir}`);
			}
			// Broad sweep scoped ONLY to our prefix — cannot touch other tools'
			// temp dirs or unrelated python/node/pi/llama-server processes: only
			// command lines that literally reference `pi-bench.` match.
			const strayLines = await killStrayBenchProcesses().catch(() => [] as string[]);
			const header = perDirReports.length > 0
				? `Swept ${perDirReports.length} registered workspace(s):\n${perDirReports.join("\n")}\n\n`
				: "";
			const body = strayLines.length > 0
				? `Killed ${strayLines.length} stray pi-bench process(es):\n${strayLines.join("\n")}`
				: "No stray pi-bench.* processes found.";
			ctx.ui.notify(header + body, "info");
		},
	});

	// ── session_shutdown sweep ─────────────────────────────────────────
	pi.on("session_shutdown", async () => {
		const dirs = Array.from(activeWorkDirs);
		for (const dir of dirs) {
			await killProcessesInDir(dir).catch(() => {});
			cleanupWorkDir(dir);
		}
		// Prefix-scoped fallback for anything we never tracked.
		await killStrayBenchProcesses().catch(() => {});
	});
}

// ── Doctor ──────────────────────────────────────────────────────────────────

/** Read the last-run metrics snapshot for /bench-doctor (null when absent/corrupt). */
function readLastRunMetrics(): {
	timestamp?: string;
	runLabel?: string;
	metrics?: {
		generation_tokens_per_second?: number | null;
		inference_tokens_per_second?: number | null;
		effective_tokens_per_second?: number | null;
		metrics_metadata?: { generation_timing_source?: string | null };
	};
} | null {
	try {
		if (!existsSync(LAST_RUN_METRICS_FILE)) return null;
		return JSON.parse(readFileSync(LAST_RUN_METRICS_FILE, "utf-8"));
	} catch {
		return null;
	}
}

async function runDoctorChecks(ctx: any): Promise<{ text: string; blocking: number; warnings: number }> {
	const lines: string[] = [];
	let blocking = 0;
	let warnings = 0;
	const ok = (s: string) => lines.push(`  [OK]    ${s}`);
	const warn = (s: string) => { warnings++; lines.push(`  [WARN]  ${s}`); };
	const err = (s: string) => { blocking++; lines.push(`  [ERROR] ${s}`); };

	// OS / arch / node
	ok(`OS: ${process.platform} ${process.arch} (node ${process.version})`);

	// Bash
	const bash = resolveBash();
	if (bash) {
		const ver = bashVersion(bash);
		if (ver) ok(`bash: ${bash.exe} — ${ver} (${bash.source})`);
		else warn(`bash found at ${bash.exe} but --version failed`);
	} else {
		err("No bash shell found. Install Git for Windows or set BENCH_BASH.");
	}

	// Python
	const python = detectPython();
	if (python) {
		ok(`python: ${python.exe} — ${python.version} (${python.source})`);
		if (python.realExecutable && python.realExecutable.toLowerCase() !== python.exe.toLowerCase()) {
			lines.push(`           resolves to ${python.realExecutable}`);
		}
		// Python subprocess execution test
		const r = await runPythonCode(python, "print('py-subprocess-ok')", { timeoutMs: 15000 });
		if (r.code === 0 && r.stdout.includes("py-subprocess-ok")) ok("python subprocess execution works");
		else err(`python subprocess failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
	} else {
		err("No functional Python 3.10+ found. Tried BENCH_PYTHON, CONDA_PREFIX, py -3, python/python3 on PATH, install dirs. Set BENCH_PYTHON to override.");
	}

	// Workspace create / write / read / delete
	let ws: string | null = null;
	try {
		ws = createBenchWorkspace();
		ok(`tmpdir: ${os.tmpdir()}; workspace created: ${ws}`);
		const probe = path.join(ws, "dir with spaces ünïcodé", "probe.txt");
		mkdirSync(path.dirname(probe), { recursive: true });
		writeFileSync(probe, "ünïcodé content ✓");
		const back = readFileSync(probe, "utf-8");
		rmSync(ws, { recursive: true, force: true });
		if (back === "ünïcodé content ✓" && !existsSync(ws)) ok("workspace write/read/delete works (incl. spaces + unicode)");
		else err("workspace write/read/delete round-trip mismatch");
	} catch (e) {
		err(`workspace creation failed: ${(e as Error).message}`);
		if (ws) { try { rmSync(ws, { recursive: true, force: true }); } catch { /* ignore */ } }
	}

	// Shell verification test
	if (bash) {
		const r = await runTracked(bash.exe, ["-lc", "echo shell-ok"], { timeoutMs: 10000 });
		if (r.code === 0 && r.stdout.includes("shell-ok")) ok("shell execution works");
		else err(`shell test failed: ${r.stderr.trim() || `exit ${r.code}`}`);
	}

	// Process cleanup capability: spawn a sleeper, kill its tree, verify death.
	{
		// Direct spawn so we hold the PID immediately.
		const { spawn } = await import("node:child_process");
		const py = python;
		if (py && bash) {
			const child = spawn(py.exe, [...py.prefixArgs, "-c", "import time; time.sleep(60)"], {
				detached: process.platform !== "win32", stdio: "ignore", windowsHide: true,
			});
			await new Promise((r) => setTimeout(r, 400));
			let alive = true;
			try { process.kill(child.pid!, 0); } catch { alive = false; }
			await killProcessTree(child.pid!);
			await new Promise((r) => setTimeout(r, 400));
			let stillAlive = true;
			try { process.kill(child.pid!, 0); } catch { stillAlive = false; }
			if (alive && !stillAlive) ok("process-tree cleanup works (spawn → kill tree → dead)");
			else if (!alive) warn("cleanup test process exited before kill (environment-dependent)");
			else err("process-tree cleanup FAILED: process survived kill");
		} else {
			warn("process cleanup test skipped (missing python or bash)");
		}
	}

	// Optional python dependencies used by some verify scripts
	if (python) {
		for (const dep of ["pandas", "numpy", "sympy", "word2number"]) {
			const r = await runPythonCode(python, `import ${dep}`, { timeoutMs: 15000 });
			if (r.code === 0) ok(`optional dep present: ${dep}`);
			else warn(`optional dep missing: ${dep} (task will pip-install it at verify time)`);
		}
	}

	// Metrics capabilities — reported separately from pass/warn checks:
	// capability support is not a blocking prerequisite, and backend timing
	// availability is never inferred from the provider name alone. It is
	// either VERIFIED from the most recent benchmark run's collected data or
	// flagged runtime-dependent.
	lines.push("Metrics:");
	lines.push(`  Output token accounting: AVAILABLE (provider usage via message_end; provider-dependent)`);
	const lastRun = readLastRunMetrics();
	const genVerified = lastRun?.metrics?.generation_tokens_per_second != null && lastRun.metrics?.metrics_metadata?.generation_timing_source != null;
	const genSource = lastRun?.metrics?.metrics_metadata?.generation_timing_source ?? null;
	const api: string | undefined = ctx?.model?.api;
	const adapterApplicable = api === "openai-completions" || api === "openai-responses";
	if (genVerified) {
		lines.push(`  Generation timing:       VERIFIED (${genSource}; observed in last run ${lastRun!.timestamp})`);
		lines.push(`  Prompt timing:           VERIFIED (${genSource}; observed in last run ${lastRun!.timestamp})`);
	} else if (adapterApplicable) {
		lines.push(`  Generation timing:       RUNTIME-DEPENDENT (llama-server stream-timings adapter; not verified by a completed run yet)`);
		lines.push(`  Prompt timing:           RUNTIME-DEPENDENT (llama-server stream-timings adapter)`);
	} else {
		lines.push(`  Generation timing:       UNAVAILABLE (no backend timing adapter for api '${api ?? "unknown"}'; benchmark still runs, generation t/s reports N/A)`);
		lines.push(`  Prompt timing:           UNAVAILABLE (no backend timing adapter)`);
	}
	lines.push(`  Inference timing:        AVAILABLE (pi request lifecycle: before_provider_request → message_end)`);
	lines.push(`  Effective timing:        AVAILABLE (monotonic performance.now wall clock)`);
	if (lastRun) {
		lines.push(`  Last run: ${lastRun.timestamp} [${lastRun.runLabel}] gen=${lastRun.metrics?.generation_tokens_per_second ?? "N/A"} inf=${lastRun.metrics?.inference_tokens_per_second ?? "N/A"} eff=${lastRun.metrics?.effective_tokens_per_second ?? "N/A"} t/s`);
	}

	// Model + task count
	const model = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "(none)";
	ok(`model: ${model}`);
	ok(`tasks: ${getAllTasks().length} total`);
	const catSummary = CATEGORIES.map((c) => `  ${c.label}: ${getAllTasks().filter(c.match).length}`).join(", ");
	lines.push(`           ${catSummary}`);

	const verdict = blocking > 0
		? `bench-doctor: ${blocking} blocking error(s), ${warnings} warning(s)`
		: warnings > 0
			? `bench-doctor: ready (${warnings} warning(s))`
			: "bench-doctor: all checks passed";
	return { text: `${verdict}\n${lines.join("\n")}`, blocking, warnings };
}

// ── Task runner ────────────────────────────────────────────────────────────

/**
 * Run a single benchmark task using Pi's native agent execution.
 *
 * 1. Set up the workspace with task files (native mkdtemp)
 * 2. Snapshot the workspace for recursive change detection (Issue #2 fix)
 * 3. Send the instruction as a user message via pi.sendUserMessage()
 * 4. Wait for the agent to finish, with timeout enforcement
 * 5. Run the verification script through the resolved bash + python
 * 6. Platform-aware process cleanup
 */
/**
 * Wrapper: resets per-task metrics, runs the task with a monotonic wall-clock
 * measurement, then attaches the task's measured duration/tokens/three
 * throughputs to the result (null when unavailable).
 * Per-task counters reset here, so consecutive runs never contaminate.
 * Returns the raw (unrounded) TaskMetrics for aggregation plus the JSON result.
 */
async function runSingleTask(
	pi: ExtensionAPI,
	ctx: any,
	task: TaskDef,
	model: string,
	bash: BashInfo,
	python: PythonInfo,
	collector: MetricsCollector,
): Promise<{ result: TaskResult; metrics: TaskMetrics }> {
	collector.beginTask();
	// Monotonic high-resolution wall clock for effective throughput.
	const wallStart = performance.now();
	const result = await runSingleTaskInternal(pi, ctx, task, model, bash, python);
	const wallSeconds = (performance.now() - wallStart) / 1000;
	const m = collector.taskMetrics(wallSeconds);
	const jsonResult: TaskResult = {
		...result,
		duration_seconds: round3(result.duration_ms / 1000),
		output_tokens: m.output_tokens,
		generation_output_tokens: m.generation_output_tokens,
		prompt_processing_duration_seconds: round3(m.prompt_processing_duration_seconds),
		generation_duration_seconds: round3(m.generation_duration_seconds),
		inference_duration_seconds: round3(m.inference_duration_seconds),
		generation_tokens_per_second: round3(m.generation_tokens_per_second),
		inference_tokens_per_second: round3(m.inference_tokens_per_second),
		effective_tokens_per_second: round3(m.effective_tokens_per_second),
		// Backward compatibility: same value/meaning as before (inference tps).
		tokens_per_second: round3(m.tokens_per_second),
		metrics_metadata: m.metrics_metadata,
	};
	return { result: jsonResult, metrics: m };
}

async function runSingleTaskInternal(
	pi: ExtensionAPI,
	ctx: any,
	task: TaskDef,
	model: string,
	bash: BashInfo,
	python: PythonInfo,
): Promise<TaskResult> {
	const start = Date.now();
	const timestamp = new Date().toISOString();

	// Step 1: Create a temp workspace with native Node APIs. Errors are
	// reported with the real fs message instead of a generic string.
	let workDir: string;
	try {
		workDir = createBenchWorkspace();
	} catch (e) {
		return {
			task: task.name,
			status: "error",
			duration_ms: Date.now() - start,
			verify_output: `Workspace creation failed: ${(e as Error).message}`,
			model,
			timestamp,
		};
	}
	if (!isOwnedWorkDir(workDir)) {
		return {
			task: task.name,
			status: "error",
			duration_ms: Date.now() - start,
			verify_output: `Workspace failed prefix guard: ${workDir}`,
			model,
			timestamp,
		};
	}

	// Record in memory + persist to registry so a crashed pi session's
	// orphans can be recovered by /bench-cleanup on the next run.
	registerWorkDir(workDir);

	// Step 2: Write setup files
	for (const [filename, content] of Object.entries(task.setup_files)) {
		const filePath = path.join(workDir, filename);
		const dir = path.dirname(filePath);
		mkdirSync(dir, { recursive: true });
		writeFileSync(filePath, content);
	}

	// Recursive snapshot AFTER setup files — any later creation, modification
	// or deletion anywhere in the workspace counts as agent activity. This
	// fixes upstream Issue #2: codegen tasks that only CREATE files no longer
	// false-fail with "Agent made no changes".
	const beforeSnapshot = snapshotDir(workDir);

	// Step 3: Send the task instruction as a user message.
	// Use deliverAs: "followUp" so it queues properly if the agent is still finishing.
	// The agent processes it natively — the user sees everything in Pi's UI.
	const instruction = [
		`[Benchmark Task: ${task.name}]`,
		"",
		task.instruction,
		"",
		`All files are in: ${workDir}`,
		`Work only within that directory. Do not modify files outside it.`,
	].join("\n");

	pi.sendUserMessage(instruction, { deliverAs: "followUp" });

	// Step 4: Wait for the agent to actually pick up the message and finish,
	// with a timeout to prevent runaway tasks (e.g. infinite loops in tests).
	const taskTimeout = task.timeout || 180000; // default 3 minutes
	let timedOut = false;

	// Brief yield to let the message get queued
	await new Promise((r) => setTimeout(r, 100));

	// Wait for agent to start processing (not idle) or for message to be consumed
	const waitStart = Date.now();
	while (ctx.isIdle() && ctx.hasPendingMessages() && Date.now() - waitStart < 10000) {
		if (Date.now() - start > taskTimeout) { timedOut = true; break; }
		await new Promise((r) => setTimeout(r, 100));
	}

	// Now wait for the agent to actually finish, polling with timeout checks
	if (!timedOut) {
		while (!ctx.isIdle() || ctx.hasPendingMessages()) {
			if (Date.now() - start > taskTimeout || ctx.signal?.aborted) break;
			// Poll in short intervals so we can check the timeout
			await new Promise((r) => setTimeout(r, 500));
		}
		if (Date.now() - start > taskTimeout) timedOut = true;
	}

	// Process timeout: a command the model ran likely hung. Kill the hung
	// process tree (platform-aware, scoped to this workspace) and tell the
	// model what happened so it can fix the code and retry.
	if (timedOut) {
		// Queue the steer message BEFORE killing the process.
		pi.sendUserMessage(
			[
				`[Benchmark] The command you just ran was killed because it exceeded the ${Math.round(taskTimeout / 1000)}s time limit.`,
				`This usually means the code has an infinite loop or hangs on certain inputs.`,
				`Fix the bug and try again. The files are in: ${workDir}`,
			].join(" "),
			{ deliverAs: "steer" },
		);

		await killProcessesInDir(workDir).catch(() => {});

		// Give the model more time to fix the code and re-run tests.
		// Extended timeout = 2x the original task timeout.
		const extendedTimeout = taskTimeout * 2;
		const extendedDeadline = start + extendedTimeout;

		while (!ctx.isIdle() || ctx.hasPendingMessages()) {
			if (Date.now() > extendedDeadline || ctx.signal?.aborted) break;
			await new Promise((r) => setTimeout(r, 500));
		}

		// If we hit the extended timeout, the model is truly stuck.
		if (Date.now() > extendedDeadline && (!ctx.isIdle() || ctx.hasPendingMessages())) {
			await killProcessesInDir(workDir).catch(() => {});
			cleanupWorkDir(workDir);
			return {
				task: task.name,
				status: "timeout",
				duration_ms: Date.now() - start,
				verify_output: `Task timed out after ${Math.round(extendedTimeout / 1000)}s (including retry window)`,
				model,
				timestamp,
			};
		}

		// Model finished — fall through to the normal verification below.
	}

	// Check if user aborted
	if (ctx.signal?.aborted) {
		await killProcessesInDir(workDir).catch(() => {});
		cleanupWorkDir(workDir);
		return {
			task: task.name,
			status: "error",
			duration_ms: Date.now() - start,
			verify_output: "Aborted by user",
			model,
			timestamp,
		};
	}

	// Step 5: Recursive change detection (created / modified / deleted).
	const afterSnapshot = snapshotDir(workDir);
	const diff = diffSnapshots(beforeSnapshot, afterSnapshot);

	if (!diff.any) {
		await killProcessesInDir(workDir).catch(() => {});
		cleanupWorkDir(workDir);
		return {
			task: task.name,
			status: "fail",
			duration_ms: Date.now() - start,
			verify_output: "Agent made no changes to any files",
			model,
			timestamp,
		};
	}

	// Step 6: Run verification — even if we timed out, the agent may have
	// applied the fix before the timeout. Give it credit if tests pass.
	const verifyCmd = buildVerifyCommand(task.verify, workDir, python);
	const verifyResult = await runTracked(bash.exe, ["-lc", verifyCmd], {
		timeoutMs: VERIFY_TIMEOUT_MS,
		signal: ctx.signal,
	});
	const verifyOutput = `${verifyResult.stdout}\n${verifyResult.stderr}`.trim();

	// Step 7: Cleanup
	await killProcessesInDir(workDir).catch(() => {});
	cleanupWorkDir(workDir);

	const changeNote =
		`[changed: ${diff.created.length} created, ${diff.modified.length} modified, ${diff.deleted.length} deleted]`;
	const output = `${verifyOutput}\n${changeNote}`.trim();

	return {
		task: task.name,
		status: verifyResult.code === 0 ? "pass" : "fail",
		duration_ms: Date.now() - start,
		verify_output: output.slice(0, 500),
		model,
		timestamp,
	};
}