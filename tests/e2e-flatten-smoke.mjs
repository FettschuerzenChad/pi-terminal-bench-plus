/**
 * E2E fixture smoke: runs a REAL task definition (quixbugs-python-flatten)
 * through workspace setup -> simulated agent fix -> change detection ->
 * verify, entirely on native Windows paths. No LLM.
 */
import { readFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { createBenchWorkspace, detectPython, resolveBash, runTracked, buildVerifyCommand, snapshotDir, diffSnapshots } from "../src/platform.ts";

const task = JSON.parse(readFileSync(new URL("../tasks/quixbugs-python-flatten.json", import.meta.url), "utf-8"));
const py = detectPython();
const bash = resolveBash();
if (!py || !bash) { console.error("missing python/bash"); process.exit(1); }

const ws = createBenchWorkspace();
for (const [f, c] of Object.entries(task.setup_files)) {
	const p = path.join(ws, f);
	mkdirSync(path.dirname(p), { recursive: true });
	writeFileSync(p, c);
}
const before = snapshotDir(ws);

// Simulate a correct agent fix
const fixed = task.setup_files["flatten.py"].replace("yield flatten(x)", "yield x");
writeFileSync(path.join(ws, "flatten.py"), fixed);

const diff = diffSnapshots(before, snapshotDir(ws));
console.log("change detection:", JSON.stringify({ created: diff.created.length, modified: diff.modified.length, deleted: diff.deleted.length, any: diff.any }));

const r = await runTracked(bash.exe, ["-lc", buildVerifyCommand(task.verify, ws, py)], { timeoutMs: 30000 });
console.log("verify exit:", r.code);
console.log("output:", (r.stdout + r.stderr).trim().slice(0, 300));

rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(diff.any && r.code === 0 ? 0 : 1);