# Pi Terminal Bench+

An enhanced fork of [pi-terminal-bench](https://github.com/latent-variable/pi-terminal-bench) by [latent-variable](https://github.com/latent-variable).

A lightweight coding benchmark for the [Pi coding agent](https://shittycodingagent.ai), with native Windows support, improved diagnostics, and more reliable task verification. Watch the agent work in real time without requiring Docker or WSL.

## What's new in Pi Terminal Bench+

- Native Windows support using Git Bash, including Python and Conda interpreter discovery.
- Cross-platform temporary workspace creation and platform-aware process cleanup.
- Extended prerequisite diagnostics via `/bench-doctor`.
- Recursive file-change detection, including newly created and deleted files.
- More accurate reporting of the model actually used.

See [Behavioral changes vs upstream](#behavioral-changes-vs-upstream-107-windows-compatibility-pass) for implementation details and known limitations.

## Install

```bash
pi install /path/to/pi-terminal-bench-plus
```

Then restart pi or run `/reload`.

## Requirements

- **pi** CLI
- **Python 3.10+** and **bash**
- *Optional:* `numpy`, `pandas`, `sympy`, `word2number` — a handful of ported Terminal-Bench tasks use these. The verify scripts auto-install on demand, so you usually don't have to care.

### Windows (native, no WSL)

- **Git for Windows** (Git Bash) is required — verify scripts use bash syntax (heredocs, `&&`). Pi resolves `C:\Program Files\Git\bin\bash.exe` automatically.
- Python discovery order: `BENCH_PYTHON` env override → active conda (`CONDA_PREFIX`) → `py -3` → `python`/`python3` on PATH → common install dirs. Microsoft Store alias stubs are rejected. Set `BENCH_PYTHON=C:\path\to\python.exe` if auto-discovery misses your interpreter. `BENCH_BASH` overrides the shell.
- Workspaces are created with Node's `fs.mkdtempSync` under `%TMPDIR%`, so spaces and unicode paths are safe.
- Run `/bench-doctor` — it reports OS, node, bash, resolved python, workspace round-trip, process cleanup, optional deps, and model, separating warnings from blocking errors.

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

| Category | Count | Command | What it tests |
|---|---|---|---|
| QuixBugs | 40 | `/bench-run quixbugs` | Single-line Python bug fixes ([upstream](https://github.com/jkoppel/QuixBugs)) |
| Terminal-Bench ports | 8 | `/bench-run terminal-bench` | Tasks ported from [Terminal-Bench](https://github.com/laude-institute/terminal-bench), Docker-free |
| Hard | 7 | `/bench-run hard` | Multi-step algorithms, parsing, concurrency |
| Long Context | 6 | `/bench-run long-context` | Multi-file refactors, test generation, API migrations |
| Code Generation | 3 | `/bench-run codegen` | Build CLIs, REST APIs, state machines from a spec |
| Performance | 2 | `/bench-run perf` | Optimize O(n²) code |
| Security | 2 | `/bench-run security` | Fix SQL injection and path traversal |
| File Operations | 2 | `/bench-run file-operations` | Read/write/transform files |
| Mathematics | 2 | `/bench-run math` | Symbolic math, arithmetic puzzles |
| Games | 2 | `/bench-run games` | Game-logic and puzzle solvers |
| Data Science | 1 | `/bench-run data-science` | pandas ETL |
| Debugging | 1 | `/bench-run debugging` | Fix a diverging ML training loop |

Run `/bench-list` to see the available tasks and `/bench-list <category>` to filter them. Use the task list for the current inventory; the category counts have not been reconciled with the unique-task total.

## Example

```bash
/bench-run quixbugs-python-bitcount                         # one task
/bench-run hard                                             # one category
/bench-run all                                              # everything
/bench-results                                              # past runs
/bench-results 1                                            # per-task detail
```

Results are written as JSON to `~/.pi/agent/pi-terminal-bench/results/`.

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

Each task has a `timeout` (default 180s; harder tasks use 240s or 360s). If a command hangs, the agent gets a 2× extended window to recover with a steer message explaining the timeout. If the agent makes no file changes, the task is recorded as FAIL — never a false PASS.

## Contributing

Pull requests are welcome, especially for platform compatibility, benchmark reliability, and additional tasks. The original project includes a subset of Terminal-Bench tasks adapted to run without Docker.

## Behavioral changes vs upstream 1.0.7 (Windows compatibility pass)

- Temp workspaces created via `fs.mkdtempSync` (prefix `pi-bench.` kept) instead of shell `mktemp`; real fs errors are reported.
- File-change detection is now a recursive workspace snapshot diff (created/modified/deleted). Fixes [upstream issue #2](https://github.com/latent-variable/pi-terminal-bench/issues/2): codegen tasks that only create files no longer fail with "Agent made no changes". Each result's verify output appends a `[changed: N created, N modified, N deleted]` note.
- `python3` in verify commands is bound to the discovered 3.10+ interpreter via a bash function; `$BENCH_WORK_DIR` is substituted as a quoted shell path (spaces/unicode safe). Test assertions, expected results and scoring are unchanged.
- If `/bench-run provider/model` differs from the active session model, a warning is shown and results record the model actually used.
- Process cleanup is platform-aware: tracked-PID tree kills (taskkill /T on Windows, process groups on unix); the Windows stray sweep matches only command lines containing `pi-bench.`. Unix pgrep/lsof behavior unchanged.
- Known limitation (Windows): a process whose command line never mentions the workspace and whose only link is its cwd is not reachable via CIM queries; agent tool commands (`bash -c "cd <dir> && ..."`) always match, and harness-spawned children are killed by tracked PID.
- Tasks share one pi session (no per-task context isolation) — unchanged from upstream.

## Credits and acknowledgements

Pi Terminal Bench+ is an independently maintained fork of [pi-terminal-bench](https://github.com/latent-variable/pi-terminal-bench), originally created by [latent-variable](https://github.com/latent-variable).

Credit for the original benchmark framework and task collection goes to the upstream author and contributors. This fork builds on their work with platform compatibility and benchmark reliability improvements.

The benchmark also incorporates tasks from or adapted from:

- [QuixBugs](https://github.com/jkoppel/QuixBugs)
- [Terminal-Bench](https://github.com/laude-institute/terminal-bench)

## License

This fork is distributed under the MIT License, retaining the original upstream copyright notice:

Copyright (c) 2026 latent-variable

See [LICENSE](LICENSE) for the full license text.
