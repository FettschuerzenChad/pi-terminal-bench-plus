# Pi Terminal Bench+

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE) ![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue.svg) ![Docker not required](https://img.shields.io/badge/Docker-not%20required-green.svg) ![Metrics schema v2](https://img.shields.io/badge/Metrics-schema%20v2-blueviolet.svg)

An enhanced fork of [pi-terminal-bench](https://github.com/latent-variable/pi-terminal-bench) by [latent-variable](https://github.com/latent-variable).

A lightweight coding benchmark for the [Pi coding agent](https://shittycodingagent.ai), with native Windows support, improved diagnostics, and more reliable task verification. Watch the agent work in real time without requiring Docker or WSL.

## What's new in Pi Terminal Bench+

- Native Windows support using Git Bash, including Python and Conda interpreter discovery.
- Cross-platform temporary workspace creation and platform-aware process cleanup.
- Extended prerequisite diagnostics via `/bench-doctor`.
- Recursive file-change detection, including newly created and deleted files.
- More accurate reporting of the model actually used.
- Three distinct token throughput metrics (generation / inference / effective t/s) in the final summary, per-task results, JSON files and `/bench-results`.

See [Behavioral changes vs upstream](#behavioral-changes-vs-upstream-107-windows-compatibility-pass) for implementation details and known limitations.

## Install

### From GitHub

```bash
pi install git:github.com/FettschuerzenChad/pi-terminal-bench-plus
```

### From a local checkout

```bash
pi install /path/to/pi-terminal-bench-plus
```

If the original benchmark is already installed, use `pi list` to identify its package source and remove that source with `pi remove <source>` before installing this fork. This avoids loading two extensions that register the same commands.

Then restart Pi or run `/reload`. Run `/bench-doctor` to check your environment before starting a benchmark.

## Requirements

- **Pi** CLI (Pi 1.10 or later for the documented provider-stream timing hook; metric availability also depends on the provider)
- **Python 3.10+** and **bash**
- *Optional:* `numpy`, `pandas`, `sympy`, `word2number` — a handful of ported Terminal-Bench tasks use these. The verify scripts auto-install on demand, so you usually don't have to care.

### Windows (native, no WSL)

- **Git for Windows** (Git Bash) is required — verify scripts use bash syntax (heredocs, `&&`). The extension can discover the standard Git Bash installation at `C:\Program Files\Git\bin\bash.exe`.
- Python discovery order: `BENCH_PYTHON` env override → active conda (`CONDA_PREFIX`) → `py -3` → `python`/`python3` on PATH → common install dirs. Microsoft Store alias stubs are rejected. Set `BENCH_PYTHON=C:\path\to\python.exe` if auto-discovery misses your interpreter. `BENCH_BASH` overrides the shell.
- Workspaces are created with Node's `fs.mkdtempSync` under the operating system's temporary directory, using the `pi-bench.` prefix. Paths containing spaces and Unicode characters are supported.
- Run `/bench-doctor` — it reports OS, Node.js, Bash, resolved Python, workspace round-trip, process cleanup, optional dependencies, model and metric capabilities, separating warnings from blocking errors.

Uses the active Pi session model, whether local (e.g. llama-server, OMLX, LM Studio, Ollama) or remote (e.g. Anthropic, OpenAI). Local inference does not require a cloud API key; remote providers may require credentials. Select the desired model in Pi before starting a benchmark. A different requested `provider/model` is not guaranteed to switch the active model; the runner warns about a mismatch and records the model actually used.

## Commands

| Command | What it does |
|---|---|
| `/bench-list [filter]` | List tasks. `filter` matches name, category, or tag |
| `/bench-run <task\|category\|all>` | Run one task, a whole category, or everything |
| `/bench-results [N]` | Recent runs. With `N`, per-task detail for run N |
| `/bench-doctor` | Check prerequisites |
| `/bench-cleanup` | Kill stray benchmark processes |

## Tasks

| Category | Command | What it tests |
|---|---|---|
| QuixBugs | `/bench-run quixbugs` | Single-line Python bug fixes ([upstream](https://github.com/jkoppel/QuixBugs)) |
| Terminal-Bench ports | `/bench-run terminal-bench` | Tasks ported from [Terminal-Bench](https://github.com/laude-institute/terminal-bench), Docker-free |
| Hard | `/bench-run hard` | Multi-step algorithms, parsing, concurrency |
| Long Context | `/bench-run long-context` | Multi-file refactors, test generation, API migrations |
| Code Generation | `/bench-run codegen` | Build CLIs, REST APIs, state machines from a spec |
| Performance | `/bench-run perf` | Optimize O(n²) code |
| Security | `/bench-run security` | Fix SQL injection and path traversal |
| File Operations | `/bench-run file-operations` | Read/write/transform files |
| Mathematics | `/bench-run math` | Symbolic math, arithmetic puzzles |
| Games | `/bench-run games` | Game-logic and puzzle solvers |
| Data Science | `/bench-run data-science` | pandas ETL |
| Debugging | `/bench-run debugging` | Fix a diverging ML training loop |

Run `/bench-list` to see the current task inventory and `/bench-list <category>` to filter it. Use the runtime inventory for the unique-task total; the category filters listed above should not be treated as mutually exclusive or summed without checking the task definitions.

## Example

```bash
/bench-run quixbugs-python-bitcount                         # one task
/bench-run hard                                             # one category
/bench-run all                                              # everything
/bench-results                                              # past runs
/bench-results 1                                            # per-task detail
```

Results are written as JSON to `~/.pi/agent/pi-terminal-bench/results/`.

## Throughput metrics

Every batch run reports three distinct tokens-per-second metrics. They measure different things — read them together, not as a single "speed" number.

### Generation t/s — raw decoding performance

```text
generation_tps = 1000 * sum(predicted_n) / sum(predicted_ms)
```

Pure output-token generation speed as reported by the inference backend itself. Uses llama-server's authoritative `timings` block (`predicted_n`, `predicted_ms`) captured from the raw provider stream (`provider_stream_event` in Pi ≥ 1.10). Excludes prompt processing/prefill, request queueing, network overhead, tool execution, verification, and workspace preparation/cleanup. `predicted_ms` is measured in milliseconds, so the factor of 1,000 converts tokens per millisecond to tokens per second. Equivalently, divide the summed generation token count by the summed generation duration in seconds. Aggregate generation throughput is never an average of per-request speeds.

Provider-reported output token counts and backend `predicted_n` counts are tracked separately and are not assumed equal (e.g. draft/speculative-decoding or tool-call tokens can differ); each throughput uses the token count matching its measured duration.

**Availability is backend-dependent.** The llama-server adapter extracts `timings` wherever the backend exposes it. Other providers/backends may not expose generation timing at all; in that case Generation t/s is reported as `N/A` and the benchmark still runs; backends without generation timing remain usable for benchmarking. Generation duration is not inferred from token arrival timestamps, and token counts are neither estimated from text length nor inferred from streaming chunk counts. `/bench-doctor` reports whether generation timing is verified, runtime-dependent, or unavailable for the current provider — it never claims support based on the provider name alone.

### Inference t/s — request-level inference performance

```text
inference_tps = sum(output_tokens) / sum(llm_request_duration_seconds)
```

Output tokens divided by total LLM request duration, where a request duration begins immediately before the request is dispatched (Pi `before_provider_request`) and ends when the response completes (Pi `message_end`). Includes request overhead, prompt processing, prefill, output generation, reasoning generation, and response streaming. Excludes tool execution, benchmark verification, workspace management, and time between requests.

Output tokens are provider-reported usage (`message.usage.output`), including reasoning and generated tool-call tokens when included in the provider’s output usage. Reasoning tokens must not be double-counted. Input, cached-input and tool-result tokens are never counted.

### Effective t/s — end-to-end benchmark token throughput

```text
effective_tps = sum(output_tokens) / benchmark_wall_clock_seconds
```

Output tokens divided by total benchmark wall-clock duration, measured with a monotonic high-resolution clock (`performance.now()`). Includes everything: workspace preparation, LLM requests, agent tool execution, tests, verification, retries and recovery, cleanup, and time between tasks.

### Interpretation

- **Generation t/s** measures raw decoding performance of the backend.
- **Inference t/s** measures request-level inference performance including prefill and streaming overhead.
- **Effective t/s** measures end-to-end output token throughput across the entire benchmark, including tool execution, verification, and other overhead. It is not a measure of useful work completed.
- Higher throughput does **not** necessarily mean better benchmark accuracy or shorter task completion time — a model that retries or generates unnecessary tokens can show higher t/s while scoring lower or taking longer. Compare pass rate, total duration and output token count alongside throughput.
- `N/A` means the measurement was unavailable (missing usage metadata, missing backend timings, or an incomplete request) — it is never a fabricated zero. If any request in a run lacks a measurement, the corresponding aggregate metric is `null` rather than a partial sum.

### Example terminal output

The following numbers are illustrative, not measured benchmark results.

```text
═══════════════════════════════════════════════════════════
  FINAL SCORE: 58/68 passed (85%)
  Model: llama-cpp/Text-128k
  Failed: 10
  Duration: 1842.573 seconds
  Output tokens: 61742
  Generation t/s: 51.452
  Inference t/s: 42.817
  Effective t/s: 33.509
  Results: C:\Users\...\.pi\agent\pi-terminal-bench\results\run-....json
═══════════════════════════════════════════════════════════
```

Duration and all throughput values use exactly three decimal places; unavailable measurements show `N/A`.

### JSON result fields (metrics schema v2)

The aggregate `summary` and each entry in `results` carry the following metrics (numeric measurements are JSON numbers, or `null` when unavailable; never NaN/Infinity). The example is illustrative; displayed throughput values are rounded to three decimal places.

```json
{
  "duration_ms": 1842573,
  "duration_seconds": 1842.573,
  "output_tokens": 61742,
  "generation_output_tokens": 61742,
  "prompt_processing_duration_seconds": 180.0,
  "generation_duration_seconds": 1200.0,
  "inference_duration_seconds": 1442.0,
  "generation_tokens_per_second": 51.452,
  "inference_tokens_per_second": 42.817,
  "effective_tokens_per_second": 33.509,
  "tokens_per_second": 42.817,
  "metrics_schema_version": 2,
  "metrics_metadata": {
    "generation_timing_source": "llama-server",
    "inference_timing_source": "pi-request-lifecycle",
    "wall_clock_source": "monotonic",
    "output_token_source": "provider-usage",
    "generation_metrics_complete": true,
    "inference_metrics_complete": true,
    "effective_metrics_complete": true,
    "llm_requests": 120,
    "requests_with_token_usage": 120,
    "requests_with_generation_timing": 120,
    "requests_with_inference_timing": 120
  }
}
```

`tokens_per_second` is retained for backward compatibility and keeps its established meaning: output tokens ÷ total LLM request duration — identical to `inference_tokens_per_second` in this fork's metric implementation (the earlier implementation used exactly that formula). For task entries, `tokens_per_second` equals the task's inference throughput.

### Historical result compatibility

`/bench-results` supports the following result formats:

- **Upstream result files** (no metrics fields): all throughput values show `N/A`.
- **Earlier Pi Terminal Bench+ files** with only `duration_seconds` / `tokens_per_second`: `tokens_per_second` is surfaced as Inference t/s because the original calculation (output tokens ÷ LLM request duration) is confirmed identical; generation and effective show `N/A`.
- **Schema v2 files**: all three metrics displayed from their explicit fields.

Historical files are never rewritten and missing measurements are never invented.

### Known limitations

- Generation timing requires a backend that exposes per-request `timings` (verified with llama-server); other backends report `N/A`.
- Requests that fail, time out, or are cancelled mid-stream may leave their duration or usage incomplete; the affected metric then reports `null` for that task and run rather than silently dropping the request.
- Context-compaction requests issued during a run are attributed to the run (they consume the benchmark's wall-clock time); their summary tokens count as output tokens if the provider reports usage for them.
- Inference duration boundaries depend on Pi lifecycle events (`before_provider_request` → `message_end`); transport-level retries inside a single provider call are not separately visible.

## Adding tasks

Drop a JSON file in `tasks/`:

```json
{
  "name": "my-task",
  "description": "What this tests",
  "instruction": "What the agent sees",
  "setup_files": { "buggy.py": "...", "test.py": "..." },
  "verify": "cd $BENCH_WORK_DIR && python3 test.py",
  "timeout": 180000,
  "tags": ["custom"]
}
```

`$BENCH_WORK_DIR` is replaced with the task's workspace. `verify` passes iff exit code is 0. Keep verifies fast (< 30s), deterministic, and scoped to the workspace.

## Safety

Each task uses a separate temporary workspace with a `pi-bench.` prefix. The runner attempts to terminate benchmark-owned processes and remove the workspace after execution, including on failure or abort. Active workspaces are recorded in `~/.pi/agent/pi-terminal-bench/active-workdirs.txt` for recovery via `/bench-cleanup`.

Cleanup is platform-aware and is intended to remain scoped to benchmark-owned resources. See the Windows process-cleanup limitation below.

**A temporary workspace is not an operating-system security sandbox.** The agent retains the permissions of its host process. Run benchmarks in a trusted environment without sensitive files or credentials accessible to the agent.

## Timeouts

Each task has a `timeout` (default 180s; harder tasks use 240s or 360s). If a command hangs, the agent gets a 2× extended window to recover with a steer message explaining the timeout. If the agent makes no file changes, the task is recorded as FAIL. This prevents unchanged workspaces from being marked as passing solely because verification returns a successful exit code.

## Contributing

Pull requests are welcome, especially for platform compatibility, benchmark reliability, and additional tasks. The original project includes a subset of Terminal-Bench tasks adapted to run without Docker.

## Behavioral changes vs upstream 1.0.7 (Windows compatibility pass)

- Temp workspaces created via `fs.mkdtempSync` (prefix `pi-bench.` kept) instead of shell `mktemp`; real fs errors are reported.
- File-change detection is now a recursive workspace snapshot diff (created/modified/deleted). Fixes [upstream issue #2](https://github.com/latent-variable/pi-terminal-bench/issues/2): codegen tasks that only create files no longer fail with "Agent made no changes". Each result's verify output appends a `[changed: N created, N modified, N deleted]` note.
- `python3` in verify commands is bound to the discovered 3.10+ interpreter via a bash function; `$BENCH_WORK_DIR` is substituted as a quoted shell path (supports spaces and Unicode). Test assertions, expected results and scoring are unchanged.
- If `/bench-run provider/model` differs from the active session model, a warning is shown and results record the model actually used.
- Process cleanup is platform-aware: tracked-PID tree kills (taskkill /T on Windows, process groups on Unix); the Windows stray sweep matches only command lines containing `pi-bench.`. Unix pgrep/lsof behavior unchanged.
- Known limitation (Windows): a process whose command line never mentions the workspace and whose only link is its cwd is not reachable via CIM queries; agent tool commands (`bash -c "cd <dir> && ..."`) always match, and harness-spawned children are killed by tracked PID.
- Tasks share one Pi session (no per-task context isolation) — unchanged from upstream. Results may therefore depend on prior tasks, task order, and session history. For model comparisons, use the same task selection and order, comparable model settings, and a fresh Pi session for each run.

## Credits and acknowledgements

Pi Terminal Bench+ is an independently maintained fork of [pi-terminal-bench](https://github.com/latent-variable/pi-terminal-bench), originally created by [latent-variable](https://github.com/latent-variable).

Credit for the original benchmark framework and task collection goes to the upstream author and contributors. This fork builds on their work with platform compatibility, benchmark reliability, and throughput measurement improvements.

The benchmark also incorporates tasks from or adapted from:

- [QuixBugs](https://github.com/jkoppel/QuixBugs)
- [Terminal-Bench](https://github.com/laude-institute/terminal-bench)

## License

This fork is distributed under the MIT License, retaining the original upstream copyright notice:

Copyright (c) 2026 latent-variable

See [LICENSE](LICENSE) for the full license text.
