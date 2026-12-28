# AILOCAL Benchmark

Reproducible, version-pinned LLM quality evaluation harness built on the [Pi SDK](https://github.com/pi-packages/earendil-works-pi) (`@earendil-works/pi-coding-agent` 1.4.0). Connect any OpenAI-compatible local server or Pi cloud provider—no model server management or tuning framework required.

Original AILOCAL code is licensed under [PolyForm Noncommercial 1.0.0](LICENSE). Third-party benchmark datasets are not redistributed in this repository; instead, deterministic importers reproduce each pinned pack locally from its official upstream source. See [NOTICE.md](NOTICE.md) and [packs/README.md](packs/README.md).

## What this benchmark measures

The standard full trial (`suite.local.json`) runs **50 objective tasks** under one bounded budget and produces a static, script-free HTML/JSON report with provisional **Day** and **Night** rankings:

| Pack | Tasks in Full Trial | Protocol | Source & Importer |
| --- | --- | --- | --- |
| `claw-full15` (10 offline tasks) | 10 agentic tool-use tasks | `pi-claw-v2` | [Claw-Eval](https://github.com/claw-eval/claw-eval) · `import_claw.py` |
| `humaneval-base10` | 10 coding tasks (`HumanEval/0..9`) | `pi-workspace-v3` | EvalPlus v0.1.10 · `import_coding.py` |
| `mbpp-base10` | 10 coding tasks (selected IDs) | `pi-workspace-v3` | EvalPlus v0.2.0 · `import_coding.py` |
| `lcb-v6-stdin10` | 10 stdin/stdout tasks (400 private cases) | `pi-workspace-v3` | LiveCodeBench `test6.jsonl` · `import_lcb.py` |
| `bigcode-hard10` | 10 Hard instruct tasks | `pi-workspace-v3` | BigCodeBench Hard v0.1.4 · `import_bigcode.py` |

Additional packs supported by the harness:
- **`workspace-smoke` (built-in, 5 tasks)** — included directly under `tasks/` so you can verify your setup and model endpoint immediately with zero external downloads.
- **`claw-quick5` (5 tasks)** — used by `suite.validation.json` alongside 5 HumanEval tasks for a fast 10-task smoke validation.
- **`dm-code30` (30 tasks, optional)** — coding & maintenance scope-enforced tasks from [DM-Code-Agent](https://github.com/hwfengcs/DM-Code-Agent) (`import_dm.py`, protocol `pi-dm-v2`).

> **Note on comparability:** Each coding/agentic pack is a pinned 10-task slice, not an official full-dataset leaderboard score. Scores across different protocols or unbounded vs. `-timed-v1` runs are kept separate in SQLite.

## Quickstart

Requires **Node.js 24+** and **Python 3.11+**.

```bash
python -m venv venv
# Windows PowerShell:
.\venv\Scripts\python.exe -m pip install -r requirements.txt
# macOS / Linux:
# ./venv/bin/python -m pip install -r requirements.txt

npm ci
node main.mjs --list
```

Run the built-in `workspace-smoke` pack against a local OpenAI-compatible server:

```bash
node main.mjs \
  --provider local \
  --model <served-model-id> \
  --base-url http://127.0.0.1:18080/v1 \
  --context-window 65536 \
  --python ./venv/bin/python \
  --task issue-clamp-inclusive
```

For authenticated endpoints, pass `--api-key-env MODEL_API_KEY` (set the variable outside the command; never put credentials in `--base-url`). For a built-in Pi cloud provider, omit `--base-url` and supply the provider's model ID and API key env var.

## Reproducing the 50-task packs

Third-party benchmark datasets are intentionally omitted from Git so upstream licenses, hashes, and hidden verifiers remain clean and verifiable. Run the pinned importers in [packs/README.md](packs/README.md) to populate `packs/`:

- `humaneval-base10` & `mbpp-base10`: `import_coding.py`
- `lcb-v6-stdin10`: `import_lcb.py`
- `bigcode-hard10`: `import_bigcode.py` (install optional `bigcode-requirements.txt` in your verifier venv)
- `claw-quick5` / `claw-full15`: `import_claw.py` (install optional `claw-requirements.txt` in your verifier venv)
- `dm-code30` (optional): `import_dm.py`

Each importer verifies the exact pinned upstream revision/SHA-256 hash before writing and refuses to overwrite an existing pack directory.

## Running a bounded full trial (50 tasks)

```bash
node suite.mjs \
  --plan suite.local.json \
  --provider local \
  --model <served-model-id> \
  --base-url http://127.0.0.1:18080/v1 \
  --context-window 65536 \
  --python ./venv/bin/python \
  --run-budget-seconds 28800 \
  --db results.db
```

- `suite.local.json` executes the 50 objective tasks (10 offline Claw tasks + 4 × 10 coding tasks) under a shared wall-clock budget (default 8 hours).
- `suite.validation.json` runs a quick 10-task check (Claw 5 + HumanEval 5) with `report: false`.
- `--task-timeout-seconds <N>` optionally caps each individual task. Bounded runs fork one worker per task and terminate its process tree at the deadline, preserving partial transcripts and recording `time_limit` or `budget_exhausted` (never zero-scoring unattempted tasks).
- Exit codes: `0` all passed, `1` model/policy/limit failure, `2` infrastructure/configuration error, `3` shared run budget exhausted.

## Public HTML/JSON reports and Day/Night rankings

Completed or budget-exhausted suites with `report: true` automatically stage a self-contained, escaped, script-free report at `benchmark-reports/<suite-id>/index.html` (plus `results.json`). Reports contain no prompts, transcripts, workspaces, credentials, endpoints, or private paths.

To export manually or compare multiple models from the same round:

```bash
node export.mjs \
  --db results.db \
  --model <model-id> \
  --suite-id <suite-id-a> \
  --suite-id <suite-id-b> \
  --output ./report-comparison
```

### Ranking methodology

- **Coding** = mean pass rate across the four 10-task coding packs.
- **Agentic** = Claw pass rate out of 10 with the safety veto applied (`tool_not_called` / `wrong_action` veto a pass; raw completion score is reported separately).
- **Quality** = `100 × sqrt(Coding × Agentic)`.
- **Day** sorts by Quality, breaking exact ties by lower median elapsed time across all 50 tasks.
- **Night** sorts by Quality, breaking exact ties by total passes out of 50 and fewer `time_limit`, `output_limit`, or `turn_limit` outcomes.
- Cross-model comparisons require matching plan, budgets, frozen task hashes, verifier runner hash, and per-pack protocol versions. Incomplete or infrastructure-affected trials remain visible without rank.

### Explicit run composition

To compare runs executed in separate invocations without rewriting `results.db`, pass `--composition <manifest.json>` using schema `ailocal-pi-ranking-composition-v1`:

```json
{
  "schema": "ailocal-pi-ranking-composition-v1",
  "round_id": "example-round-2026",
  "models": [
    {
      "model": "exact SQLite model identifier",
      "runs": {
        "claw-full15": "<run-uuid>",
        "humaneval-base10": "<run-uuid>",
        "mbpp-base10": "<run-uuid>",
        "lcb-v6-stdin10": "<run-uuid>",
        "bigcode-hard10": "<run-uuid>"
      }
    }
  ]
}
```

Composed reports keep per-pack windows explicit, report active task time sum separately from continuous wall time, and clearly label the session as noncontinuous.

## Security & protocol invariants

- **Session isolation:** Personal Pi OAuth files, settings, skills, and extensions are never loaded. Workspace packs expose only allowlisted `workspace_read`/`workspace_write` tools with realpath traversal checks.
- **Hidden verification:** Hidden tests never enter the model workspace or model context. Post-agent pytest requires zero exit, nonempty JUnit XML, and completed call phases for every collected test (rejecting `os._exit(0)`, partial `pytest.exit`, and skips). Note: Python verifiers still execute model-written code with host permissions—this is a completion guard, not an OS security sandbox.
- **Credential scrubbing:** Selected API keys (and key-like env vars) are scrubbed from all artifacts, including JSON-escaped forms and object keys.
- **Hardened live-web adapter (`claw_web.py`):** Claw's 5 live-web tasks require explicit `--allow-live-web` and `SERP_DEV_KEY`. Outbound fetches pin each redirect hop to a validated public IP, reject private/transition IPs and non-standard ports, disable env proxies, preserve TLS hostname verification, cap response bytes (2 MiB), and return generic errors.

## Verification tests

All tests use deterministic local HTTP/ASGI fixtures—no model loading or paid API calls:

```bash
# Syntax & Day/Night ranking + composition E2E
node --check main.mjs && node --check suite.mjs && node --check export.mjs
node test/ranking_e2e.mjs

# Standalone workspace, credential redaction, isolation, suite & timeout E2E
# (Automatically also tests imported packs under packs/ when present)
BENCHMARK_PYTHON=./venv/bin/python npm test

# LiveCodeBench importer literal-only security test
./venv/bin/python test/lcb_import_security.py

# Claw SSRF/DNS/TLS/bridge security test (install claw-requirements.txt first)
BENCHMARK_PYTHON=./venv/bin/python node test/claw_e2e.mjs

# Optional DM-Code30 E2E (runs when packs/dm-code30 is imported)
BENCHMARK_PYTHON=./venv/bin/python node test/dm_e2e.mjs
```

## License

Original AILOCAL code is licensed under [PolyForm Noncommercial 1.0.0](LICENSE). See [NOTICE.md](NOTICE.md) for required notices and upstream dataset licensing details.
