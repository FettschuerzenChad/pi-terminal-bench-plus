/**
 * Deterministic regression tests for pi-terminal-bench Windows compatibility
 * and benchmark correctness. No LLM involved — fixtures only.
 *
 * Run: node --experimental-strip-types tests/run-tests.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
	createBenchWorkspace,
	isOwnedWorkDir,
	toShellPath,
	bashQuote,
	resolveBash,
	detectPython,
	runTracked,
	runPythonCode,
	killProcessTree,
	killProcessesInDir,
	snapshotDir,
	diffSnapshots,
	buildVerifyCommand,
	WORKDIR_PREFIX,
} from "../src/platform.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail = "") {
	if (cond) { passed++; console.log(`  [PASS] ${name}`); }
	else { failed++; failures.push(`${name} ${detail}`); console.log(`  [FAIL] ${name} ${detail}`); }
}

const isWin = process.platform === "win32";

// ── 1. Workspace creation (spaces, unicode, prefix) ─────────────────────────
console.log("\n== workspace creation ==");
{
	const weirdBase = path.join(os.tmpdir(), `benchtest ${WORKDIR_PREFIX.slice(0, -1)} ünïcodé dir`);
	mkdirSync(weirdBase, { recursive: true });
	let ws = "";
	let err = "";
	try { ws = createBenchWorkspace(weirdBase); } catch (e) { err = (e as Error).message; }
	check("mkdtemp in base with spaces+unicode", ws !== "" && err === "", err);
	check("workspace carries pi-bench. prefix", isOwnedWorkDir(ws));
	check("prefix guard rejects foreign dir", !isOwnedWorkDir(path.join(os.tmpdir(), "tmp.abc123")));

	// write/read/delete with unicode content
	const probe = path.join(ws, "ünïcodé sub dir", "файл.txt");
	mkdirSync(path.dirname(probe), { recursive: true });
	writeFileSync(probe, "ünïcodé ✓");
	check("unicode write/read round-trip", readFileSync(probe, "utf-8") === "ünïcodé ✓");
	rmSync(ws, { recursive: true, force: true });
	check("workspace delete", !existsSync(ws));
	rmSync(weirdBase, { recursive: true, force: true });
}

// ── 2. Path conversion / quoting ─────────────────────────────────────────────
console.log("\n== path + quoting ==");
{
	if (isWin) {
		check("win drive conversion", toShellPath("C:\\Users\\a b\\x") === "/c/Users/a b/x");
		check("win lowercase drive", toShellPath("D:\\Ünï\\x") === "/d/Ünï/x");
	} else {
		check("unix passthrough", toShellPath("/tmp/pi-bench.abc") === "/tmp/pi-bench.abc");
	}
	check("quote spaces", bashQuote("a b") === "'a b'");
	check("quote single-quote", bashQuote("a'b") === `'a'\\''b'`);
}

// ── 3. Python discovery ──────────────────────────────────────────────────────
console.log("\n== python discovery ==");
{
	const py = detectPython();
	check("python 3.10+ discovered", py !== null, py ? "" : "(none found)");
	if (py) {
		check("python version >= 3.10", py.major === 3 && py.minor >= 10, `got ${py.version}`);
		const r = await runPythonCode(py, "print('ok')", { timeoutMs: 15000 });
		check("python subprocess executes", r.code === 0 && r.stdout.includes("ok"), r.stderr);
		// BENCH_PYTHON override respected
		const prev = process.env.BENCH_PYTHON;
		process.env.BENCH_PYTHON = py.exe;
		const py2 = detectPython();
		process.env.BENCH_PYTHON = prev;
		check("BENCH_PYTHON override", py2 !== null && py2.source === "BENCH_PYTHON env");
	}
}
const py = detectPython();

// ── 4. Shell execution ───────────────────────────────────────────────────────
console.log("\n== shell execution ==");
const bash = resolveBash();
check("bash resolved", bash !== null, bash ? `(${bash.exe})` : "");
if (bash && py) {
	// python3 alias maps to discovered interpreter inside bash
	const r = await runTracked(bash.exe, ["-lc", buildVerifyCommand("python3 -c \"import sys; print(sys.version_info[:2])\"", "/tmp/x", py)], { timeoutMs: 15000 });
	check("python3 alias in verify cmd", r.code === 0 && /\(3, 1[0-9]\)/.test(r.stdout), `${r.stdout}${r.stderr}`);

	// workspace path with spaces + unicode, cd via quoted shell path
	const ws = createBenchWorkspace();
	const marker = path.join(ws, "ünïcodé dir", "ok.txt");
	mkdirSync(path.dirname(marker), { recursive: true });
	writeFileSync(marker, "yes");
	const shellDir = bashQuote(toShellPath(ws));
	const r2 = await runTracked(bash.exe, ["-lc", `cd ${shellDir} && cat 'ünïcodé dir/ok.txt'`], { timeoutMs: 15000 });
	check("bash cd into spaces+unicode workspace", r2.code === 0 && r2.stdout.trim() === "yes", `${r2.stdout}${r2.stderr}`);
	rmSync(ws, { recursive: true, force: true });
}

// ── 5. Verification fixture (pass + fail cases) ──────────────────────────────
console.log("\n== verification fixtures ==");
if (bash && py) {
	const ws = createBenchWorkspace();
	// Simulated "agent output": a correct hello.txt
	writeFileSync(path.join(ws, "hello.txt"), "Hello, world!");
	const verify = `cd $BENCH_WORK_DIR && python3 -c "import pathlib; t=pathlib.Path('hello.txt').read_text().strip(); assert t == 'Hello, world!', f'got {t!r}'"`;
	const r = await runTracked(bash.exe, ["-lc", buildVerifyCommand(verify, ws, py)], { timeoutMs: 15000 });
	check("verify passes on correct output", r.code === 0, r.stderr);

	// Wrong output -> nonzero exit (tests NOT weakened)
	writeFileSync(path.join(ws, "hello.txt"), "Hello world");
	const r2 = await runTracked(bash.exe, ["-lc", buildVerifyCommand(verify, ws, py)], { timeoutMs: 15000 });
	check("verify fails on wrong output", r2.code !== 0, `unexpected exit ${r2.code}`);
	rmSync(ws, { recursive: true, force: true });
}

// ── 6. Change detection (Issue #2) ───────────────────────────────────────────
console.log("\n== change detection ==");
{
	const ws = createBenchWorkspace();
	writeFileSync(path.join(ws, "setup.py"), "x = 1\n");
	const before = snapshotDir(ws);
	check("snapshot covers setup files", before.size === 1);

	// codegen case: only NEW files created, setup untouched -> change detected
	mkdirSync(path.join(ws, "src"), { recursive: true });
	writeFileSync(path.join(ws, "src", "app.py"), "print('hi')\n");
	const diff1 = diffSnapshots(before, snapshotDir(ws));
	check("created file detected (Issue #2)", diff1.created.includes("src/app.py") && diff1.any);

	// modified file
	writeFileSync(path.join(ws, "setup.py"), "x = 2\n");
	const diff2 = diffSnapshots(before, snapshotDir(ws));
	check("modified file detected", diff2.modified.includes("setup.py"));

	// deleted file
	rmSync(path.join(ws, "setup.py"));
	const diff3 = diffSnapshots(before, snapshotDir(ws));
	check("deleted file detected", diff3.deleted.includes("setup.py"));

	// no change
	const s4 = snapshotDir(ws);
	const diff4 = diffSnapshots(s4, snapshotDir(ws));
	check("no-change reports no change", !diff4.any);
	rmSync(ws, { recursive: true, force: true });
}

// ── 7. Timeout + cancellation ────────────────────────────────────────────────
console.log("\n== timeout + cancellation ==");
if (py) {
	const t0 = Date.now();
	const r = await runTracked(py.exe, [...py.prefixArgs, "-c", "import time; time.sleep(30)"], { timeoutMs: 800 });
	const dt = Date.now() - t0;
	check("timeout kills child", r.killed && dt < 5000, `dt=${dt} killed=${r.killed}`);

	const ac = new AbortController();
	const p = runTracked(py.exe, [...py.prefixArgs, "-c", "import time; time.sleep(30)"], { signal: ac.signal });
	await new Promise((res) => setTimeout(res, 300));
	ac.abort();
	const r2 = await p;
	check("abort kills child", r2.killed, `killed=${r2.killed}`);
}

// ── 8. Process-tree kill + dir-scoped cleanup ────────────────────────────────
console.log("\n== process cleanup ==");
if (py && bash) {
	// 8a. Direct tree kill: parent python spawns a sleeping child; both must die.
	const ws = createBenchWorkspace();
	const parentCode =
		`import subprocess,sys,time;` +
		`p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(120)']);` +
		`print(p.pid,flush=True);time.sleep(120)`;
	// argv contains the workspace dir (like `bash -c "cd <dir> && python ..."`)
	const parent = spawn(py.exe, [...py.prefixArgs, "-c", parentCode, ws.replace(/\\/g, "/")], {
		detached: !isWin, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
	});
	let childPid = 0;
	parent.stdout.on("data", (d: Buffer) => { const n = parseInt(d.toString().trim(), 10); if (n > 0) childPid = n; });
	await new Promise((r) => setTimeout(r, 1500));
	check("test fixture processes alive", parent.exitCode === null && childPid > 0, `childPid=${childPid}`);
	await killProcessesInDir(ws);
	await new Promise((r) => setTimeout(r, 1000));
	const dead = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
	check("dir-scoped kill removed argv-bound parent", dead(parent.pid!), `pid=${parent.pid}`);
	check("dir-scoped kill removed child tree", dead(childPid), `pid=${childPid}`);
	try { rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) { console.log("Failures:\n" + failures.join("\n")); process.exit(1); }