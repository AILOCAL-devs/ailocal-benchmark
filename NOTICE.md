# Licensing scope and third-party material

Required Notice: Copyright (c) 2026 AILOCAL

Original AILOCAL contributions in this repository are licensed under PolyForm Noncommercial 1.0.0; see [LICENSE](LICENSE). This is source-available software for permitted noncommercial purposes. This notice does not relicense third-party material or remove rights its authors already granted.

Third-party benchmark datasets are not redistributed in this repository. When reproduced locally via the included importers (`import_*.py`), each dataset retains its upstream license and attribution:

| Material | Upstream terms and provenance |
| --- | --- |
| Pi SDK (`@earendil-works/pi-coding-agent`) and npm dependencies | Their respective package licenses remain applicable; Pi is MIT. See `package-lock.json`. |
| `claw_web.py` (SSRF-hardened live-web ASGI adapter) | Derived from [Claw-Eval](https://github.com/claw-eval/claw-eval), MIT. |
| HumanEval (via `import_coding.py`) | MIT; EvalPlus snapshot v0.1.10. |
| MBPP / EvalPlus (via `import_coding.py`) | Original MBPP CC BY 4.0; EvalPlus Apache-2.0, snapshot v0.2.0. |
| LiveCodeBench slice (via `import_lcb.py`) | Upstream dataset card declares `cc` without a variant; original problems attributed to AtCoder. No MIT or specific CC variant is inferred. |
| BigCodeBench Hard (via `import_bigcode.py`) | Apache-2.0, snapshot v0.1.4. |
| Claw-Eval tasks, fixtures, offline services (via `import_claw.py`) | MIT; see upstream `LICENSE` in [claw-eval](https://github.com/claw-eval/claw-eval). |
| DM-Code-Agent tasks (via `import_dm.py`) | MIT; see upstream `LICENSE` in [hwfengcs/DM-Code-Agent](https://github.com/hwfengcs/DM-Code-Agent). |

Retain the license and attribution of each imported source if you redistribute reproduced packs. AILOCAL's license does not establish missing dataset permissions or resolve an unspecified upstream license variant.
