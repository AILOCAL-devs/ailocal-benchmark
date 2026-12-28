# AILOCAL Benchmark Harness

## Purpose
Standalone, reproducible LLM quality evaluation through the version-pinned Pi SDK (`1.4.0`). Local and cloud models are connected endpoints; model-server management and runtime tuning are outside this repository.

## Core Contracts
- Keep Pi SDK `1.4.0` pinned and preserve the `undici` security override in `package.json`/`package-lock.json`; require `npm audit --omit=dev --audit-level=high` in CI.
- Original contributions use [LICENSE](LICENSE) (PolyForm Noncommercial 1.0.0) and [NOTICE.md](NOTICE.md). Never commit reproduced third-party datasets under `packs/*/` or run outputs (`results.db*`, `benchmark-artifacts/`, `benchmark-reports/`).
- SQLite `results.db` is canonical (`benchmark_runs`, `benchmark_tasks`, `benchmark_suites`). Preserve protocol identities (`pi-workspace-v3`, `pi-claw-v2`, `pi-dm-v2`, and `-timed-v1` suffixes for bounded runs); never pool incompatible protocols or rewrite historical rows.
- Workspace packs expose only allowlisted `workspace_read`/`workspace_write` tools with realpath checks; Claw packs expose only declared mock API tools. Hidden verifiers/rubrics never enter model context and run post-session.
- Bounded runs (`suite.mjs` or `--run-budget-seconds`/`--task-timeout-seconds`) fork one worker per task and terminate its process tree at the deadline, saving partial evidence and recording `time_limit` or `budget_exhausted` (never zero-scoring unattempted tasks).
- `verifier.mjs` / `pytest_runner.py` enforce zero exit, nonempty JUnit XML, and completed call phases for all collected tests without skips/interruption. Note that this is a completion guard, not an OS security sandbox.
- `claw_web.py` validates every redirect hop, rejects non-public/transition IPs and nonstandard ports, pins connections to validated IPs with TLS hostname verification, disables environment proxies, caps response bytes, and returns generic errors. Live-web Claw tasks require explicit `--allow-live-web` and `SERP_DEV_KEY`.
- Objective sessions isolate Pi resources from personal settings, skills, extensions, and repository instructions. Always scrub selected API keys and key-like env vars (including escaped forms and JSON property names) from all artifacts.
- `export.mjs` generates escaped, script-free HTML and metadata JSON from SQLite without prompts, transcripts, workspaces, credentials, endpoints, or private paths.

## Verification
- `node --check main.mjs && node --check suite.mjs && node --check export.mjs`
- `node test/ranking_e2e.mjs`
- `BENCHMARK_PYTHON=<venv-python> npm test`
- `<venv-python> test/lcb_import_security.py`
- `BENCHMARK_PYTHON=<venv-python> node test/claw_e2e.mjs`
- `BENCHMARK_PYTHON=<venv-python> node test/dm_e2e.mjs` (when `packs/dm-code30` is imported)
