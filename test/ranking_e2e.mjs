import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { exportReport } from '../export.mjs';

const directory = await mkdtemp(join(tmpdir(), 'pi-ranking-e2e-'));
try {
  const database = join(directory, 'results.db');
  const db = new DatabaseSync(database);
  db.exec(`CREATE TABLE benchmark_runs (
    run_id TEXT PRIMARY KEY, protocol TEXT, pi_version TEXT, provider TEXT, model TEXT,
    config_json TEXT, started_at TEXT, finished_at TEXT, status TEXT
  ); CREATE TABLE benchmark_tasks (
    run_id TEXT, task_id TEXT, outcome TEXT, passed INTEGER, elapsed_sec REAL,
    task_hash TEXT, artifact TEXT, score REAL, score_json TEXT
  ); CREATE TABLE benchmark_suites (
    suite_id TEXT PRIMARY KEY, provider TEXT, model TEXT, config_json TEXT,
    progress_json TEXT, started_at TEXT, finished_at TEXT, status TEXT
  );`);
  const packs = ['claw-full15', 'humaneval-base10', 'mbpp-base10', 'lcb-v6-stdin10', 'bigcode-hard10'];
  const protocols = ['pi-claw-v2', 'pi-humaneval-v1', 'pi-mbpp-v1', 'pi-lcb-v6', 'pi-bigcode-hard-v1'];
  const plan = { report: true, packs: [{ pack: packs[0], tasks: Array.from({ length: 10 }, (_, i) => `claw-${i}`) }, ...packs.slice(1).map(pack => ({ pack }))] };
  const suiteConfig = { ...plan, plan_hash: 'same-plan', run_budget_seconds: 28800, task_timeout_seconds: null };
  const comparison = [
    { model: 'alpha', seconds: 10, clawPasses: 8, codingPasses: 8, timeout: true, started: '2026-01-01' },
    { model: 'beta', seconds: 5, clawPasses: 7, codingPasses: 9, timeout: false, started: '2026-01-02' },
    { model: 'gamma', seconds: 5, clawPasses: 8, codingPasses: 8, timeout: false, started: '2026-01-03' },
  ];
  for (const candidate of comparison) {
    const suiteId = `suite-${candidate.model}`;
    db.prepare('INSERT INTO benchmark_suites VALUES (?,?,?,?,?,?,?,?)').run(suiteId, 'fixture', candidate.model, JSON.stringify(suiteConfig), '[]', candidate.started, new Date(Date.parse(candidate.started) + 10000).toISOString(), 'complete');
    for (let packIndex = 0; packIndex < packs.length; packIndex++) {
      const runId = `${candidate.model}-${packIndex}`;
      const taskIds = packIndex === 0 ? plan.packs[0].tasks : Array.from({ length: 10 }, (_, i) => `${packs[packIndex]}-${i}`);
      const config = { pack: packs[packIndex], suite_id: suiteId, context_window: candidate.model === 'gamma' ? 32768 : 65536, context_source: 'operator-declared',
        run_budget_seconds: 28800 - packIndex * 100 - candidate.seconds, task_timeout_seconds: null, max_output_tokens: 4096, temperature: 0,
        runner_hash: 'runner-hash', auto_retry: false, compaction: false, thinking_requested: 'off', task_hashes: Object.fromEntries(taskIds.map(id => [id, `hash-${id}`])),
        tools: ['workspace_read', 'workspace_write'], turn_limits: null, safety_tool_veto: packIndex === 0 };
      db.prepare('INSERT INTO benchmark_runs VALUES (?,?,?,?,?,?,?,?,?)').run(runId, protocols[packIndex], '1.4.0', 'fixture', candidate.model,
        JSON.stringify(config), candidate.started, candidate.started, 'complete');
      for (let i = 0; i < taskIds.length; i++) {
        const passCount = packIndex === 0 ? candidate.clawPasses : candidate.codingPasses;
        const passed = i < passCount ? 1 : 0;
        const outcome = candidate.timeout && packIndex === 0 && i === 9 ? 'time_limit' : passed ? 'passed' : 'failed';
        const artifact = join(directory, `${runId}-${i}.json`);
        await writeFile(artifact, JSON.stringify({ messages: [], tool_calls: packIndex === 0 && i === 0 ? [{ status: 400 }, { status: 500 }] : [] }));
        db.prepare('INSERT INTO benchmark_tasks VALUES (?,?,?,?,?,?,?,?,?)').run(runId, taskIds[i], outcome, passed,
          candidate.seconds, `hash-${taskIds[i]}`, artifact, packIndex === 0 ? 0.75 : null, null);
      }
    }
  }
  db.prepare('INSERT INTO benchmark_suites VALUES (?,?,?,?,?,?,?,?)').run('suite-incomplete', 'fixture', 'incomplete', JSON.stringify(suiteConfig), '[]', '2026-01-04', '2026-01-04', 'budget_exhausted');
  for (const [pack, protocol] of [['workspace-smoke', 'pi-workspace-v3'], ['claw-quick5', 'pi-claw-v2'], ['dm-code30', 'pi-dm-v2'], ['vibe-coding', 'pi-vibe-v1-timed-v1']]) {
    const runId = `gamma-history-${pack}`;
    const taskId = `${pack}-historical-task`;
    const artifact = join(directory, `${runId}.json`);
    await writeFile(artifact, JSON.stringify({ messages: [], tool_calls: [] }));
    db.prepare('INSERT INTO benchmark_runs VALUES (?,?,?,?,?,?,?,?,?)').run(runId, protocol, '1.4.0', 'fixture', 'gamma',
      JSON.stringify({ pack, suite_id: null, context_window: 32768, context_source: 'operator-declared', task_hashes: { [taskId]: `hash-${taskId}` } }),
      '2025-12-01', '2025-12-01', 'complete');
    db.prepare('INSERT INTO benchmark_tasks VALUES (?,?,?,?,?,?,?,?,?)').run(runId, taskId, pack === 'vibe-coding' ? 'generated' : 'passed',
      pack === 'vibe-coding' ? null : 1, 1, `hash-${taskId}`, artifact, null, null);
  }
  db.close();
  const output = join(directory, 'report');
  await exportReport({ db: database, model: 'alpha', output, suiteIds: ['suite-alpha', 'suite-gamma', 'suite-beta', 'suite-incomplete'] });
  const report = JSON.parse(await readFile(join(output, 'results.json'), 'utf8'));
  assert.deepEqual(report.rankings.day.map(row => row.model), ['gamma', 'alpha', 'beta']);
  assert.deepEqual(report.rankings.night.map(row => row.model), ['gamma', 'alpha', 'beta']);
  assert.equal(report.rankings.day[0].quality, 80);
  assert.equal(report.rankings.day[0].coding, 80);
  assert.equal(report.rankings.day[0].agentic, 80);
  assert.equal(report.rankings.day[0].claw_completion_score, 0.75);
  assert.equal(report.rankings.day[0].total_trial_seconds, 10);
  assert.equal(report.rankings.day[0].claw_tool_calls, 2);
  assert.equal(report.rankings.day[0].claw_tool_errors, 1, 'only explicit Claw client-side tool errors count; server errors are excluded');
  assert.deepEqual(report.rankings.round, ['suite-alpha', 'suite-gamma', 'suite-beta', 'suite-incomplete']);
  assert.equal(report.rankings.incomplete.some(row => row.model === 'incomplete'), true);
  const isolated = join(directory, 'single-model-report');
  await exportReport({ db: database, model: 'alpha', output: isolated });
  const single = JSON.parse(await readFile(join(isolated, 'results.json'), 'utf8'));
  assert.deepEqual(single.rankings.day.map(row => row.model), ['alpha'], 'an automatic report never silently selects a cross-model comparison set');
  const automaticHistoryOutput = join(directory, 'automatic-history-report');
  await exportReport({ db: database, model: 'gamma', output: automaticHistoryOutput });
  const automaticHistory = JSON.parse(await readFile(join(automaticHistoryOutput, 'results.json'), 'utf8'));
  for (const pack of [...packs, 'workspace-smoke', 'claw-quick5', 'dm-code30', 'vibe-coding']) {
    assert(automaticHistory.runs.some(run => run.pack === pack), `unselected exports retain historical ${pack}`);
  }
  assert.equal(automaticHistory.coverage.expected_packs.includes('vibe-coding'), true, 'automatic reports retain broad pack coverage');
  const selectedSuiteOutput = join(directory, 'selected-suite-report');
  await exportReport({ db: database, model: 'gamma', output: selectedSuiteOutput, suiteIds: ['suite-gamma'] });
  const selectedSuite = JSON.parse(await readFile(join(selectedSuiteOutput, 'results.json'), 'utf8'));
  assert.deepEqual(selectedSuite.runs.map(run => run.pack).sort(), [...packs].sort());
  assert.deepEqual(selectedSuite.suites.map(suite => suite.suite_id), ['suite-gamma']);
  assert.deepEqual(selectedSuite.coverage, { expected_packs: packs, recorded_packs: packs, missing_packs: [] });
  const selectedSuiteHtml = await readFile(join(selectedSuiteOutput, 'index.html'), 'utf8');
  for (const pack of ['workspace-smoke', 'claw-quick5', 'dm-code30', 'vibe-coding']) {
    assert.doesNotMatch(JSON.stringify(selectedSuite), new RegExp(pack));
    assert.doesNotMatch(selectedSuiteHtml, new RegExp(pack));
  }
  assert.doesNotMatch(selectedSuiteHtml, /tarefas de vibe coding/i);
  assert.doesNotMatch(selectedSuiteHtml, /Sem resultados registrados/);
  const html = await readFile(join(output, 'index.html'), 'utf8');
  assert.match(html, /Ranking Pi · Day/);
  assert.match(html, /Ranking Pi · Night/);
  assert.match(html, /pi-claw-v2/);
  assert.doesNotMatch(html, /workspace_read/);
  const runIds = model => Object.fromEntries(packs.map((pack, i) => [pack, `${model}-${i}`]));
  const compositionPath = join(directory, 'private-composition-selection.json');
  await writeFile(compositionPath, JSON.stringify({ schema: 'ailocal-pi-ranking-composition-v1', round_id: 'fixture-composition', models: [
    { model: 'gamma', runs: runIds('gamma') }, { model: 'beta', runs: runIds('beta') }, { model: 'alpha', runs: runIds('alpha') },
  ] }));
  const countSuites = () => { const store = new DatabaseSync(database, { readOnly: true }); try { return store.prepare('SELECT COUNT(*) AS n FROM benchmark_suites').get().n; } finally { store.close(); } };
  const before = countSuites();
  const composedOutput = join(directory, 'composed-report');
  await exportReport({ db: database, model: 'gamma', output: composedOutput, composition: compositionPath });
  const composed = JSON.parse(await readFile(join(composedOutput, 'results.json'), 'utf8'));
  assert.deepEqual(composed.rankings.day.map(row => row.model), ['gamma', 'beta']);
  assert.deepEqual(composed.runs.map(run => run.pack).sort(), [...packs].sort());
  assert.deepEqual(composed.suites, []);
  assert.deepEqual(composed.coverage, { expected_packs: packs, recorded_packs: packs, missing_packs: [] });
  assert.equal(composed.rankings.incomplete.some(row => row.model === 'alpha' && row.reason === 'infrastructure_or_missing_task_result'), true);
  assert.equal(composed.rankings.composition.sessions_are_separate, true);
  assert.equal(composed.rankings.day[0].active_task_seconds, 250);
  assert.equal(composed.rankings.day[0].total_trial_seconds, null, 'composition must not use date differences between source runs');
  assert.notEqual(composed.rankings.day[0].run_budget_windows_seconds['humaneval-base10'], composed.rankings.day[0].run_budget_windows_seconds['mbpp-base10']);
  assert.doesNotMatch(await readFile(join(composedOutput, 'results.json'), 'utf8'), /private-composition-selection/);
  assert.equal(countSuites(), before);
  const composedHtml = await readFile(join(composedOutput, 'index.html'), 'utf8');
  assert.match(composedHtml, /Composi\u00e7\u00e3o n\u00e3o evidencia autonomia cont\u00ednua ou de longa dura\u00e7\u00e3o/);
  for (const pack of ['workspace-smoke', 'claw-quick5', 'dm-code30', 'vibe-coding']) assert.doesNotMatch(composedHtml, new RegExp(pack));
  assert.doesNotMatch(composedHtml, /tarefas de vibe coding/i);
  assert.doesNotMatch(composedHtml, /Sem resultados registrados/);
  console.log(JSON.stringify({ status: 'passed', ranking: report.rankings.day.map(row => row.model) }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
