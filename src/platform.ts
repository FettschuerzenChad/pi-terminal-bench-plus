/**
 * Cross-platform helpers for pi-terminal-bench.
 *
 * Pure Node.js — no Pi imports — so the regression tests in tests/ can
 * exercise them directly. Handles native Windows (Git Bash, taskkill,
 * CIM process queries) while keeping macOS/Linux behavior intact.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** All benchmark workspaces carry this prefix so cleanup can target only our dirs. */
export const WORKDIR_PREFIX = "pi-bench.";

// ── Workspace creation ───────────────────────────────────────────────────────

/**
 * Create a benchmark workspace with the native Node API instead of shelling
 * out to `mktemp` (whose `-t` flag semantics differ between BSD, GNU coreutils
 * and Git Bash). Errors propagate with their real fs message.
 */
export function createBenchWorkspace(baseDir?: string): string {
	const base = baseDir && existsSync(baseDir) ? baseDir : os.tmpdir();
	mkdirSync(base, { recursive: true });
	return mkdtempSync(path.join(base, WORKDIR_PREFIX));
}

/** True only for directories carrying our prefix — the single cleanup rule. */
export function isOwnedWorkDir(dir: string): boolean {
	if (!dir) return false;
	return path.basename(dir).startsWith(WORKDIR_PREFIX);
}

// ── Path / quoting helpers ───────────────────────────────────────────────────

/**
 * Convert a native path for use inside bash (Git Bash / MSYS2 accept the
 * msys-style `/c/...` form; unix paths pass through unchanged).
 */
export function toShellPath(p: string): string {
	if (process.platform !== "win32") return p;
	const m = /^([A-Za-z]):[\\/](.*)$/s.exec(p);
	if (!m) return p.replace(/\\/g, "/");
	return "/" + m[1]!.toLowerCase() + "/" + m[2]!.replace(/\\/g, "/");
}

/** Single-quote a string for safe use as one bash word (spaces, $, ', unicode). */
export function bashQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

// ── Bash resolution ──────────────────────────────────────────────────────────

export interface BashInfo { exe: string; source: string; }

function fileExists(p: string): boolean {
	try { return existsSync(p); } catch { return false; }
}

/**
 * Resolve the bash executable. Mirrors Pi's own preference order:
 * Git Bash in known locations, then bash on PATH (never the System32 WSL
 * launcher or the WindowsApps alias), then /bin/bash on unix.
 * BENCH_BASH overrides everything.
 */
export function resolveBash(): BashInfo | null {
	if (process.env.BENCH_BASH && fileExists(process.env.BENCH_BASH)) {
		return { exe: process.env.BENCH_BASH, source: "BENCH_BASH env" };
	}
	if (process.platform !== "win32") {
		if (fileExists("/bin/bash")) return { exe: "/bin/bash", source: "/bin/bash" };
		return null; // caller falls back to PATH lookup via spawn("bash")
	}
	const pf = process.env.ProgramFiles ?? "C:\\Program Files";
	const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
	for (const root of [pf, pf86]) {
		const cand = path.join(root, "Git", "bin", "bash.exe");
		if (fileExists(cand)) return { exe: cand, source: "Git for Windows (known location)" };
	}
	// PATH scan for bash.exe, excluding WSL (System32) and Store aliases.
	const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
	for (const entry of pathEntries) {
		let norm: string;
		try { norm = path.normalize(entry).toLowerCase(); } catch { continue; }
		if (norm.includes("windowsapps")) continue;
		if (norm === path.normalize(path.join(process.env.SystemRoot ?? "C:\\Windows", "system32")).toLowerCase()) continue;
		const cand = path.join(entry, "bash.exe");
		if (fileExists(cand)) return { exe: cand, source: "PATH" };
	}
	return null;
}

export function bashVersion(bash: BashInfo): string | null {
	try {
		const r = spawnSync(bash.exe, ["--version"], { encoding: "utf-8", timeout: 10000, windowsHide: true });
		if (r.status !== 0) return null;
		return (r.stdout.split("\n")[0] ?? "").trim();
	} catch { return null; }
}

// ── Python discovery ─────────────────────────────────────────────────────────

export interface PythonInfo {
	exe: string;
	prefixArgs: string[];
	version: string;
	major: number;
	minor: number;
	patch: number;
	realExecutable: string;
	source: string;
}

const PY_PROBE = "import sys,sysconfig;print('%d.%d.%d' % sys.version_info[:3]);print(sys.executable)";

function probePython(exe: string, prefixArgs: string[], source: string): PythonInfo | null {
	if (process.platform === "win32") {
		// Reject Microsoft Store execution aliases outright.
		const norm = exe.toLowerCase().replace(/\//g, "\\");
		if (norm.includes("\\microsoft\\windowsapps\\")) return null;
	}
	try {
		const r = spawnSync(exe, [...prefixArgs, "-c", PY_PROBE], {
			encoding: "utf-8", timeout: 20000, windowsHide: true,
		});
		if (r.error || r.status !== 0) return null;
		const lines = (r.stdout ?? "").trim().split(/\r?\n/);
		const vm = /^(\d+)\.(\d+)\.(\d+)$/.exec(lines[0] ?? "");
		if (!vm) return null;
		const major = Number(vm[1]), minor = Number(vm[2]), patch = Number(vm[3]);
		if (major !== 3 || minor < 10) return null; // require 3.10+
		return {
			exe, prefixArgs, version: lines[0]!, major, minor, patch,
			realExecutable: (lines[1] ?? "").trim() || exe, source,
		};
	} catch {
		return null;
	}
}

/**
 * Find a functional Python 3.10+ interpreter. Order:
 * 1. BENCH_PYTHON env (explicit configuration)
 * 2. Active Conda environment (CONDA_PREFIX)
 * 3. `py -3` launcher (Windows)
 * 4. `python` / `python3` on PATH (Store aliases rejected)
 * 5. Scan common install directories (highest version first, Windows)
 */
export function detectPython(): PythonInfo | null {
	const candidates: { exe: string; prefixArgs: string[]; source: string }[] = [];
	const push = (exe: string, source: string, prefixArgs: string[] = []) => candidates.push({ exe, source, prefixArgs });

	if (process.env.BENCH_PYTHON) push(process.env.BENCH_PYTHON, "BENCH_PYTHON env");

	if (process.platform === "win32") {
		if (process.env.CONDA_PREFIX) push(path.join(process.env.CONDA_PREFIX, "python.exe"), "active conda env (CONDA_PREFIX)");
		push("py", "py launcher (-3)", ["-3"]);
		push("python", "PATH");
		push("python3", "PATH");
		const scanRoots = [
			path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Python"),
			path.join(process.env.ProgramFiles ?? "", "Python"),
			path.join(process.env.ProgramFiles ?? "", "Python312"),
			"C:\\Python",
		];
		const seenDirs = new Set<string>();
		for (const root of scanRoots) {
			if (!root || !existsSync(root)) continue;
			let dirs: string[] = [];
			try { dirs = readdirSync(root); } catch { continue; }
			dirs = dirs.filter((d) => /^Python3\d+$/.test(d)).sort().reverse();
			if (/^Python3\d+$/.test(path.basename(root)) && !seenDirs.has(root)) {
				push(path.join(root, "python.exe"), "install scan");
				seenDirs.add(root);
				continue;
			}
			for (const d of dirs) {
				const cand = path.join(root, d, "python.exe");
				if (!seenDirs.has(cand) && fileExists(cand)) {
					push(cand, "install scan");
					seenDirs.add(cand);
				}
			}
		}
	} else {
		if (process.env.CONDA_PREFIX) push(path.join(process.env.CONDA_PREFIX, "bin", "python"), "active conda env (CONDA_PREFIX)");
		push("python3", "PATH");
		push("python", "PATH");
	}

	const seen = new Set<string>();
	for (const c of candidates) {
		const key = `${c.exe.toLowerCase()} ${c.prefixArgs.join(" ")}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const info = probePython(c.exe, c.prefixArgs, c.source);
		if (info) return info;
	}
	return null;
}

/** Run a Python one-liner with the discovered interpreter. */
export function runPythonCode(py: PythonInfo, code: string, opts: RunOptions = {}) {
	return runTracked(py.exe, [...py.prefixArgs, "-c", code], opts);
}

// ── Tracked process execution ────────────────────────────────────────────────

export interface RunOptions {
	timeoutMs?: number;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}

export interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	killed: boolean;
	pid?: number;
}

/**
 * Spawn a child process, tracking its real PID. On timeout or abort the
 * whole child tree is killed (taskkill /T on Windows, process group on unix).
 */
export function runTracked(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
	return new Promise<RunResult>((resolve) => {
		let child;
		try {
			child = spawn(cmd, args, {
				cwd: opts.cwd,
				env: opts.env ?? process.env,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (e) {
			resolve({ code: null, stdout: "", stderr: String(e), killed: false });
			return;
		}
		let stdout = "";
		let stderr = "";
		let killed = false;
		let done = false;
		const finish = (code: number | null) => {
			if (done) return;
			done = true;
			if (timer) clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			resolve({ code, stdout, stderr, killed, pid: child.pid });
		};
		const kill = () => { killed = true; if (child.pid) void killProcessTree(child.pid); };
		const timer = opts.timeoutMs && opts.timeoutMs > 0
			? setTimeout(() => { stderr += `\n[bench] killed after ${opts.timeoutMs}ms timeout`; kill(); }, opts.timeoutMs)
			: null;
		const onAbort = () => { stderr += "\n[bench] aborted"; kill(); };
		if (opts.signal) {
			if (opts.signal.aborted) { kill(); }
			else opts.signal.addEventListener("abort", onAbort, { once: true });
		}
		child.stdout.on("data", (d) => { stdout += d; });
		child.stderr.on("data", (d) => { stderr += d; });
		child.on("error", (e) => { stderr += `\n[bench] spawn error: ${e.message}`; finish(null); });
		child.on("close", (code) => finish(code));
	});
}

/** Kill a process tree by PID. Windows: taskkill /T /F. Unix: process group, then fallback. */
export async function killProcessTree(pid: number): Promise<void> {
	if (!pid || pid <= 0) return;
	if (process.platform === "win32") {
		await new Promise<void>((res) => {
			const k = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
			k.on("error", () => res());
			k.on("close", () => res());
		});
		return;
	}
	for (const sig of ["SIGTERM", "SIGKILL"] as const) {
		let hit = false;
		try { process.kill(-pid, sig); hit = true; } catch { /* no group */ }
		if (!hit) { try { process.kill(pid, sig); } catch { /* already gone */ } }
		if (sig === "SIGTERM") await new Promise((r) => setTimeout(r, 250));
	}
}

// ── Process discovery scoped to benchmark workspaces ────────────────────────

/**
 * Kill processes that reference `dir` in their command line (Windows: CIM
 * query, self excluded) or via pgrep (unix). Never matches processes outside
 * a pi-bench workspace reference — pi, llama-server and unrelated pythons
 * don't mention our temp dirs and are untouched.
 */
export async function killProcessesInDir(dir: string): Promise<number[]> {
	if (!dir || !isOwnedWorkDir(dir)) return [];
	const killed: number[] = [];
	if (process.platform === "win32") {
		// CIM exposes CommandLine only (not cwd). Agent tool commands run as
		// `bash -c "cd <dir> && ..."` so the wrapper's argv contains the dir;
		// taskkill /T then takes the whole tree with it. Match native, slash
		// and msys (/c/...) forms. Processes with ONLY a cwd reference and no
		// argv reference are not reachable without Sysinternals — documented
		// limitation; our own verify children are always tracked by PID.
		const variants = Array.from(new Set([dir, dir.replace(/\\/g, "/"), toShellPath(dir)]));
		const conds = variants.map((v) => `$_.CommandLine.Contains(${JSON.stringify(v)})`).join(" -or ");
		const script =
			`Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and (${conds}) } | ForEach-Object { $_.ProcessId }`;
		const res = await runTracked("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 10000 });
		for (const line of res.stdout.split(/\r?\n/)) {
			const pid = parseInt(line.trim(), 10);
			if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
				await killProcessTree(pid);
				killed.push(pid);
			}
		}
		return killed;
	}
	// Unix: pgrep on the dir (argv or realpath), then walk descendants before killing.
	const script = `
set +e
dir=${JSON.stringify(dir)}
dir_real=$(cd "$dir" 2>/dev/null && pwd -P || echo "$dir")
roots=$(pgrep -f "$dir" 2>/dev/null; pgrep -f "$dir_real" 2>/dev/null)
[ -z "$roots" ] && exit 0
all="$roots"; frontier="$roots"
for _ in 1 2 3 4 5 6 7 8; do
	[ -z "$frontier" ] && break
	kids=$(printf '%s\\n' $frontier | xargs -n1 pgrep -P 2>/dev/null | grep -E '^[0-9]+$' | sort -u)
	[ -z "$kids" ] && break
	new=$(printf '%s\\n' $kids | grep -vxF -f <(printf '%s\\n' $all) 2>/dev/null)
	[ -z "$new" ] && break
	all=$(printf '%s\\n%s\\n' "$all" "$new" | sort -u)
	frontier="$new"
done
printf '%s\\n' $all | xargs kill 2>/dev/null
sleep 0.5
printf '%s\\n' $all | xargs kill -9 2>/dev/null
printf '%s\\n' $all
`;
	const res = await runTracked("/bin/bash", ["-c", script], { timeoutMs: 10000 });
	for (const line of res.stdout.split(/\r?\n/)) {
		const pid = parseInt(line.trim(), 10);
		if (Number.isFinite(pid) && pid > 0) killed.push(pid);
	}
	return killed;
}

/**
 * Broad stray sweep, strictly prefix-scoped: only processes whose command
 * line contains "pi-bench." are matched. Unix uses the pgrep script; Windows
 * uses a CIM query. Returns human-readable lines for the report.
 */
export async function killStrayBenchProcesses(): Promise<string[]> {
	const lines: string[] = [];
	if (process.platform === "win32") {
		const script =
			`Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('pi-bench.') } | ForEach-Object { "$($_.ProcessId)|$($_.Name)|$($_.CommandLine)" }`;
		const res = await runTracked("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 10000 });
		for (const line of res.stdout.split(/\r?\n/)) {
			const m = /^(\d+)\|([^|]*)\|(.*)$/.exec(line.trim());
			if (!m) continue;
			const pid = parseInt(m[1]!, 10);
			if (pid <= 0 || pid === process.pid) continue;
			await killProcessTree(pid);
			lines.push(`  killed PID ${pid}: ${m[2]} ${m[3]!.slice(0, 100)}`);
		}
		return lines;
	}
	const script = `
set +e
roots=$(pgrep -f 'pi-bench\\.' 2>/dev/null)
[ -z "$roots" ] && exit 0
all="$roots"; frontier="$roots"
for _ in 1 2 3 4 5 6 7 8; do
	[ -z "$frontier" ] && break
	kids=$(printf '%s\\n' $frontier | xargs -n1 pgrep -P 2>/dev/null | grep -E '^[0-9]+$' | sort -u)
	[ -z "$kids" ] && break
	new=$(printf '%s\\n' $kids | grep -vxF -f <(printf '%s\\n' $all) 2>/dev/null)
	[ -z "$new" ] && break
	all=$(printf '%s\\n%s\\n' "$all" "$new" | sort -u)
	frontier="$new"
done
for pid in $all; do
	cmd=$(ps -p "$pid" -o args= 2>/dev/null)
	[ -n "$cmd" ] && echo "  killed PID $pid: $cmd"
	kill "$pid" 2>/dev/null
done
sleep 0.5
for pid in $all; do kill -9 "$pid" 2>/dev/null; done
`;
	const res = await runTracked("/bin/bash", ["-c", script], { timeoutMs: 10000 });
	return res.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

// ── Workspace change detection (Issue #2 fix) ───────────────────────────────

/** Recursive content snapshot: relative path -> md5. Covers created/modified/deleted. */
export function snapshotDir(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (d: string, rel: string) => {
		let entries;
		try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			const r = rel ? `${rel}/${e.name}` : e.name;
			const p = path.join(d, e.name);
			if (e.isDirectory()) walk(p, r);
			else if (e.isFile()) {
				try { out.set(r, createHash("md5").update(readFileSync(p)).digest("hex")); } catch { /* unreadable */ }
			}
		}
	};
	walk(dir, "");
	return out;
}

export interface ChangeDiff {
	created: string[];
	modified: string[];
	deleted: string[];
	any: boolean;
}

export function diffSnapshots(before: Map<string, string>, after: Map<string, string>): ChangeDiff {
	const created: string[] = [];
	const modified: string[] = [];
	const deleted: string[] = [];
	for (const [k, v] of after) {
		if (!before.has(k)) created.push(k);
		else if (before.get(k) !== v) modified.push(k);
	}
	for (const k of before.keys()) if (!after.has(k)) deleted.push(k);
	return { created, modified, deleted, any: created.length + modified.length + deleted.length > 0 };
}

// ── Verification command construction ───────────────────────────────────────

/**
 * Prepare a task's verify command for this platform:
 * - $BENCH_WORK_DIR -> quoted, shell-form workspace path (spaces/unicode safe)
 * - python3 -> bash function bound to the discovered interpreter, so every
 *   `python3` invocation (including pip bootstraps via sys.executable) uses
 *   the same functional 3.10+ interpreter without renaming anything.
 */
export function buildVerifyCommand(verify: string, workDir: string, py: PythonInfo | null): string {
	const dir = bashQuote(toShellPath(workDir));
	const cmd = verify.split("$BENCH_WORK_DIR").join(dir);
	if (!py) return cmd;
	const pyArgs = py.prefixArgs.map(bashQuote).join(" ");
	const fn = `python3() { ${bashQuote(py.exe)}${pyArgs ? ` ${pyArgs}` : ""} "$@"; }\n`;
	return fn + cmd;
}