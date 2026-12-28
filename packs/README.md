# Reproducing Frozen Benchmark Packs

Third-party benchmark datasets are not committed to this public repository. Each pack below can be reproduced deterministically into `packs/<pack-name>` from its pinned upstream release using the included importers. Every importer verifies exact upstream hashes before writing and refuses to overwrite an existing directory.

> Locally imported directories under `packs/*/` are git-ignored by default.

## 1. HumanEval (`humaneval-base10`) and MBPP (`mbpp-base10`)

Install `evalplus==0.3.1` in an import environment (separate from or alongside your verifier venv):

```bash
pip install evalplus==0.3.1
python import_coding.py --pack humaneval-base10 --output packs/humaneval-base10
python import_coding.py --pack mbpp-base10 --output packs/mbpp-base10
```

- **HumanEval** (MIT, EvalPlus v0.1.10): `HumanEval/0` through `HumanEval/9`, original base `check(candidate)` assertions.
- **MBPP** (CC BY 4.0 / EvalPlus Apache-2.0, v0.2.0): `Mbpp/2, 3, 4, 6, 7, 8, 9, 11, 12, 14`, literal base `assertion` field. Note: `Mbpp/2` requires an exact tuple in its hidden assertion even though its prompt example compares via `set(...)`; this upstream criterion is preserved verbatim.

Running either imported pack requires only `requirements.txt` (`pytest`), not `evalplus`.

## 2. LiveCodeBench v6 stdin (`lcb-v6-stdin10`)

Download the pinned `test6.jsonl` snapshot from Hugging Face and import it:

```bash
hf download livecodebench/code_generation_lite test6.jsonl \
  --repo-type dataset \
  --revision 0fe84c3912ea0c4d4a78037083943e8f0c4dd505

python import_lcb.py --source <path-to-test6.jsonl> --output packs/lcb-v6-stdin10
python test/lcb_import_security.py
```

- **Selection:** 10 stdin/stdout tasks (`abc387_b/f/a/c`, `abc388_d/b/g/c/a/f`, 400 private cases total).
- **Security:** `import_lcb.py` verifies the whole-file SHA-256 and extracts literal JSON through a restricted opcode parser without calling `pickle.loads`.
- **License note:** Upstream dataset card declares `cc` without specifying a variant; original problems are attributed to AtCoder.

## 3. BigCodeBench Hard (`bigcode-hard10`)

Install `datasets` in your import environment, download the pinned parquet file, and install `bigcode-requirements.txt` in your verifier venv:

```bash
hf download bigcode/bigcodebench-hard data/v0.1.4-00000-of-00001.parquet \
  --repo-type dataset \
  --revision 298d2cc7b96612e15e47313c3603ee124cee0c1f

python import_bigcode.py --source <path-to-parquet> --output packs/bigcode-hard10
python -m pip install -r bigcode-requirements.txt
```

- **Selection:** First 10 v0.1.4 Hard instruct tasks (`/13, /15, /17, /19, /34, /37, /82, /89, /92, /93`). Apache-2.0.

## 4. Claw Tiers (`claw-quick5` / `claw-full15`)

Clone [claw-eval](https://github.com/claw-eval/claw-eval) at the pinned commit recorded in `import_claw.py` (`18f4e07d5c03b24dcd5ebfbb705f234a4ea844ff`), install `claw-requirements.txt` in your verifier venv, and run:

```bash
python -m pip install -r claw-requirements.txt
python import_claw.py --source <path-to-claw-eval-checkout> --output packs/claw-tiers
```

- **Selection:** 5 quick tasks (`claw-quick5`) and 15 full tasks (`claw-full15`: 10 offline + 5 live-web). `suite.local.json` selects the 10 offline tasks. MIT.
- `--legacy-scorer` defaults to `./claw_legacy_score.py` and checks its pinned SHA-256.
- Live-web tasks use the hardened `claw_web.py` adapter and only run when `--allow-live-web` and `SERP_DEV_KEY` are explicitly provided.

## 5. DM-Code-Agent (`dm-code30`, optional)

Download the four pinned MIT source files from commit `e4530be37e6f972d9735381e524cab4b5f732ddd` of [hwfengcs/DM-Code-Agent](https://github.com/hwfengcs/DM-Code-Agent) into a local folder using their basenames (`tasks.py`, `models.py`, `test_coding_benchmarks.py`, `LICENSE`), then run:

```bash
python import_dm.py --source <dm-source-folder> --output packs/dm-code30
```

- Raw URLs:
  - `https://raw.githubusercontent.com/hwfengcs/DM-Code-Agent/e4530be37e6f972d9735381e524cab4b5f732ddd/dm_agent/benchmarks/tasks.py`
  - `https://raw.githubusercontent.com/hwfengcs/DM-Code-Agent/e4530be37e6f972d9735381e524cab4b5f732ddd/dm_agent/benchmarks/models.py`
  - `https://raw.githubusercontent.com/hwfengcs/DM-Code-Agent/e4530be37e6f972d9735381e524cab4b5f732ddd/tests/test_coding_benchmarks.py`
  - `https://raw.githubusercontent.com/hwfengcs/DM-Code-Agent/e4530be37e6f972d9735381e524cab4b5f732ddd/LICENSE`

## Verifying imported packs

Once any packs are imported, re-run the E2E suite to validate stubs, oracles, and isolation against your local copy:

```bash
BENCHMARK_PYTHON=./venv/bin/python npm test
BENCHMARK_PYTHON=./venv/bin/python node test/claw_e2e.mjs
BENCHMARK_PYTHON=./venv/bin/python node test/dm_e2e.mjs
```
