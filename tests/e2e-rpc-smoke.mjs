/**
 * E2E smoke: real Pi RPC process, real local llama-cpp model, two small
 * benchmark tasks. Captures extension notify output (incl. the final summary)
 * and prints the newest JSON result file. No mocks.
 *
 * Run: node tests/e2e-rpc-smoke.mjs
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const PI = process.env.PI_BIN ?? "pi";
const RESULTS = path.join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".pi", "agent", "pi-terminal-bench", "results");

const before = new Set(readdirSync(RESULTS).filter((f) => f.endsWith(".json")));

const child = spawn(`${PI} --mode rpc --no-session --provider llama-cpp --model Text-128k`, {
	shell: true, stdio: ["pipe", "pipe", "ignore"],
});

const notifyTexts = [];
let buf = "";
let done = false;
let extraPromptsSent = false;
const deadline = Date.now() + 900_000;

const timer = setInterval(() => {
	if (Date.now() > deadline || done) {
		done = true;
		clearInterval(timer);
		child.kill();
		report();
	}
}, 1000);

function report() {
	console.log("\n===== EXTENSION NOTIFY OUTPUT =====");
	for (const t of notifyTexts) console.log(t);
	const after = readdirSync(RESULTS).filter((f) => f.endsWith(".json") && !before.has(f));
	console.log("\n===== NEW RESULT FILE(S) =====");
	for (const f of after) console.log(JSON.stringify(JSON.parse(readFileSync(path.join(RESULTS, f), "utf-8")), null, 2));
	if (after.length === 0) console.log("(none)");
	process.exit(done && notifyTexts.some((t) => t.includes("FINAL SCORE")) ? 0 : 1);
}

child.stdout.on("data", (chunk) => {
	buf += chunk.toString();
	let idx;
	while ((idx = buf.indexOf("\n")) >= 0) {
		const line = buf.slice(0, idx).replace(/\r$/, "");
		buf = buf.slice(idx + 1);
		if (!line.trim()) continue;
		let rec;
		try { rec = JSON.parse(line); } catch { continue; }
		if (rec.type === "extension_ui_request" && rec.method === "notify" && typeof rec.message === "string") {
			notifyTexts.push(rec.message);
			if (rec.message.includes("FINAL SCORE") && !extraPromptsSent) {
				// Backward-compat check: review legacy + new result files.
				extraPromptsSent = true;
				child.stdin.write(JSON.stringify({ type: "prompt", message: "/bench-results" }) + "\n");
				child.stdin.write(JSON.stringify({ type: "prompt", message: "/bench-results 1" }) + "\n");
				child.stdin.write(JSON.stringify({ type: "prompt", message: "/bench-results 2" }) + "\n");
				setTimeout(() => {
					done = true;
					clearInterval(timer);
					child.kill();
					report();
				}, 8000);
			}
		}
	}
});

child.stdin.write(JSON.stringify({ type: "prompt", message: "/bench-run quixbugs-python-flatten quixbugs-python-gcd" }) + "\n");