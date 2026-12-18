# pi-terminal-bench+

68 coding tasks for [pi](https://shittycodingagent.ai). No Docker, no frameworks, no API keys — just the pi CLI and Python 3.10+. You watch the agent work in real time.

## Install

```bash
pi install /path/to/pi-terminal-bench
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

Runs against any model pi has configured — local (OMLX, LM Studio, Ollama) or remote (Anthropic, OpenAI). Defaults to your active model; append `provider/model` to any command to override.

## Commands

| Command | What it does |
|---|---|
| `/bench-list [filter]` | List tasks. `filter` matches name, category, or tag |
| `/bench-run <task\|category\|all>` | Run one task, a whole category, or everything |
| `/bench-results [N]` | Recent runs. With `N`, per-task detail for run N |
| `/bench-doctor` | Check prerequisites |
| `/bench-cleanup` | Kill stray benchmark processes |

## Tasks — 68 across 11 categories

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

Run `/bench-list <category>` to see individual task names.

## Example

```bash
/bench-run quixbugs-python-bitcount                         # one task
/bench-run hard                                             # one category
/bench-run quixbugs anthropic/claude-sonnet-4-20250514      # override model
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

Every task runs in an isolated temp directory with a `pi-bench.` prefix (`$TMPDIR/pi-bench.XXXXXX`). After each task — pass, fail, or abort — the runner kills lingering processes (including descendants reparented to launchd) and removes the workspace. Active workspaces are persisted to `~/.pi/agent/pi-terminal-bench/active-workdirs.txt`, so `/bench-cleanup` can sweep orphans from crashed sessions.

**Every cleanup path is scoped strictly to paths matching `pi-bench.`** — Homebrew, Xcode, git, and any other tool's temp files are untouchable.

## Timeouts

Each task has a `timeout` (default 180s; harder tasks use 240s or 360s). If a command hangs, the agent gets a 2× extended window to recover with a steer message explaining the timeout. If the agent makes no file changes, the task is recorded as FAIL — never a false PASS.

## Contributing

PRs welcome. Terminal-Bench has 241 Docker-based tasks; we've ported a subset that runs without Docker and will expand over time.

## Behavioral changes vs upstream 1.0.7 (Windows compatibility pass)

- Temp workspaces created via `fs.mkdtempSync` (prefix `pi-bench.` kept) instead of shell `mktemp`; real fs errors are reported.
- File-change detection is now a recursive workspace snapshot diff (created/modified/deleted). Fixes upstream issue #2: codegen tasks that only create files no longer fail with "Agent made no changes". Each result's verify output appends a `[changed: N created, N modified, N deleted]` note.
- `python3` in verify commands is bound to the discovered 3.10+ interpreter via a bash function; `$BENCH_WORK_DIR` is substituted as a quoted shell path (spaces/unicode safe). Test assertions, expected results and scoring are unchanged.
- If `/bench-run provider/model` differs from the active session model, a warning is shown and results record the model actually used.
- Process cleanup is platform-aware: tracked-PID tree kills (taskkill /T on Windows, process groups on unix); the Windows stray sweep matches only command lines containing `pi-bench.`. Unix pgrep/lsof behavior unchanged.
- Known limitation (Windows): a process whose command line never mentions the workspace and whose only link is its cwd is not reachable via CIM queries; agent tool commands (`bash -c "cd <dir> && ..."`) always match, and harness-spawned children are killed by tracked PID.
- Tasks share one pi session (no per-task context isolation) — unchanged from upstream.
