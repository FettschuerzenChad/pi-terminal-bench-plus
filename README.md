# Pi Terminal Bench+

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE) ![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue.svg) ![Docker not required](https://img.shields.io/badge/Docker-not%20required-green.svg)

A lightweight coding benchmark for the [Pi coding agent](https://shittycodingagent.ai), based on [pi-terminal-bench](https://github.com/latent-variable/pi-terminal-bench) by [latent-variable](https://github.com/latent-variable).

Benchmark local or remote LLMs in real time — no Docker or WSL required.

## What's new

- Native Windows support with Git Bash and automatic Python/Conda discovery.
- Cross-platform temporary workspaces and process cleanup.
- Improved diagnostics, model reporting and file-change detection ([upstream issue #2](https://github.com/latent-variable/pi-terminal-bench/issues/2)).
- Benchmark duration, output token counts and three throughput metrics, including per-task and JSON results.

## Installation

```bash
pi install git:github.com/FettschuerzenChad/pi-terminal-bench-plus
```

Alternatively, install from a local checkout:

```bash
pi install /path/to/pi-terminal-bench-plus
```

If the original extension is installed, identify its source with `pi list` and uninstall it with `pi remove <source>` to avoid conflicting commands. Restart Pi or run `/reload`, then run `/bench-doctor`.

### Requirements

- Pi CLI, Python 3.10+ and Bash (Git for Windows on Windows).
- Pi 1.10+ for the documented provider-stream timing hook; generation metrics also require backend support.
- Optional Python packages (`numpy`, `pandas`, `sympy`, `word2number`) are installed on demand by relevant verification scripts.

Python discovery supports active Conda environments, `py -3` and PATH. Set `BENCH_PYTHON` or `BENCH_BASH` to an executable path to override discovery.

Select your model in Pi before running a benchmark. Local backends such as llama-server, LM Studio and Ollama do not require a cloud API key; remote providers may require credentials. Requesting a different `provider/model` does not guarantee a model switch; the benchmark warns about mismatches and records the model actually used.

## Commands

| Command | Description |
|---|---|
| `/bench-list [filter]` | List or filter tasks |
| `/bench-run <task\|category\|all>` | Run one task, a category or all tasks |
| `/bench-results [N]` | Review past runs or per-task results for run N |
| `/bench-doctor` | Check prerequisites and metric availability |
| `/bench-cleanup` | Clean up orphaned benchmark resources |

### Examples

```text
/bench-run quixbugs-python-bitcount
/bench-run hard
/bench-run all
/bench-results 1
```

Tasks cover QuixBugs, Terminal-Bench ports, hard problems, long-context tasks, code generation, performance, security, file operations, mathematics, games, data science and debugging. Run `/bench-list` for the current inventory.

## Benchmark results

Example output (illustrative):

```text
FINAL SCORE: 58/68 passed (85%)
Model: llama-cpp/Text-128k
Failed: 10
Duration: 1842.573 seconds
Output tokens: 61742
Generation t/s: 51.452
Inference t/s: 42.817
Effective t/s: 33.509
Results: .../results/run-....json
```

| Metric | Calculation |
|---|---|
| **Generation t/s** | Backend-generated tokens ÷ decoding time (no prefill) |
| **Inference t/s** | Output tokens ÷ total LLM request time (includes prefill, excludes tools) |
| **Effective t/s** | Output tokens ÷ total benchmark time (includes tools, tests, verification and cleanup) |

All durations in these formulas are in seconds. Throughput is calculated from summed tokens and durations, not averaged per-request speeds. Output tokens include reasoning and tool-call tokens when counted by the provider, but exclude input tokens. Generation t/s uses backend timing metadata (e.g. llama-server: `1000 × sum(predicted_n) / sum(predicted_ms)`) and may use a different token count.

Missing or incomplete measurements are shown as `N/A` (`null` in JSON); generation timing is backend-dependent. Compare speed alongside pass rate, total duration and token count.

Results are saved to `~/.pi/agent/pi-terminal-bench/results/`. Metrics schema v2 includes per-task and aggregate durations, token counts, throughput values and measurement metadata. Older result files remain readable; legacy `tokens_per_second` represents inference throughput in this fork.

## Adding tasks

Create a JSON file in `tasks/`:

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

Verification must exit with code 0; unchanged workspaces fail. Keep verification fast and deterministic. The default timeout is 180 seconds, with longer limits for harder tasks and a recovery window for hanging commands.

## Safety and limitations

- Temporary `pi-bench.` workspaces and process cleanup are **not a security sandbox**. The agent retains host permissions. Use a trusted environment without accessible sensitive files or credentials.
- On Windows, orphaned processes linked to a workspace only through their working directory may escape cleanup if they are not tracked and their command line does not identify the workspace.
- Tasks share a Pi session. For fair comparisons, start a fresh session for each run and use identical task selection, order and comparable model settings.
- Context compaction during a run contributes to its metrics when usage is available. Internal provider retries may not be separately measurable.

## Credits and license

An independently maintained fork of [pi-terminal-bench](https://github.com/latent-variable/pi-terminal-bench). Credit for the original framework and task collection goes to latent-variable and upstream contributors, including tasks adapted from [QuixBugs](https://github.com/jkoppel/QuixBugs) and [Terminal-Bench](https://github.com/laude-institute/terminal-bench).

Licensed under the [MIT License](LICENSE), retaining the original copyright notice: Copyright (c) 2026 latent-variable.

Pull requests are welcome.
