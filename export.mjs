import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join, posix, win32 } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const escape = value => String(value ?? '—').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const publicModel = value => win32.isAbsolute(value) ? win32.basename(value) : posix.isAbsolute(value) ? posix.basename(value) : value;
const rankingPacks = ['claw-full15', 'humaneval-base10', 'mbpp-base10', 'lcb-v6-stdin10', 'bigcode-hard10'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function candidateRuns(db, suite) {
  return db.prepare("SELECT * FROM benchmark_runs WHERE json_extract(config_json,'$.suite_id')=? ORDER BY run_id").all(suite.suite_id).map(run => {
    const config = JSON.parse(run.config_json);
    return { run, config, tasks: db.prepare('SELECT task_id,outcome,passed,elapsed_sec,task_hash,score,artifact FROM benchmark_tasks WHERE run_id=? ORDER BY rowid').all(run.run_id) };
  });
}

function validateComposition(composition) {
  if (!composition || Object.keys(composition).sort().join(',') !== 'models,round_id,schema'
    || composition.schema !== 'ailocal-pi-ranking-composition-v1'
    || typeof composition.round_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(composition.round_id)
    || !Array.isArray(composition.models) || !composition.models.length) throw new Error('Invalid ranking composition manifest');
  const models = new Set();
  const runs = new Set();
  for (const entry of composition.models) {
    if (!entry || Object.keys(entry).sort().join(',') !== 'model,runs' || typeof entry.model !== 'string' || !entry.model
      || !entry.runs || Object.keys(entry.runs).sort().join(',') !== [...rankingPacks].sort().join(',')) throw new Error('Each composition model must select one run for each of the five full-trial packs');
    if (models.has(entry.model)) throw new Error('Select at most one composed row per model');
    models.add(entry.model);
    for (const runId of Object.values(entry.runs)) {
      if (typeof runId !== 'string' || !runId || runs.has(runId)) throw new Error('Composition run IDs must be unique nonempty strings');
      runs.add(runId);
    }
  }
  return composition;
}

async function loadRankings(database, selectedModel, requestedSuiteIds, composition) {
  const db = new DatabaseSync(resolve(database), { readOnly: true });
  try {
    let selected;
    let byId = new Map();
    if (composition) {
      const manifest = validateComposition(composition);
      selected = manifest.models.map(entry => ({ model: entry.model, status: 'composed', compositionRuns: entry.runs,
        runs: rankingPacks.map(pack => {
          const run = db.prepare('SELECT * FROM benchmark_runs WHERE run_id=?').get(entry.runs[pack]);
          if (!run) return null;
          const config = JSON.parse(run.config_json);
          if (run.model !== entry.model || config.pack !== pack) return null;
          const tasks = db.prepare('SELECT task_id,outcome,passed,elapsed_sec,task_hash,score,artifact FROM benchmark_tasks WHERE run_id=? ORDER BY rowid').all(run.run_id);
          return { run, config, tasks };
        }) }));
    } else {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='benchmark_suites'").get()) return null;
      const suites = db.prepare('SELECT * FROM benchmark_suites ORDER BY started_at,suite_id').all().map(suite => ({ ...suite, config: JSON.parse(suite.config_json) }));
      byId = new Map(suites.map(suite => [suite.suite_id, suite]));
      const chosen = requestedSuiteIds?.length
        ? requestedSuiteIds.map(id => byId.get(id)).filter(Boolean)
        : [suites.filter(suite => suite.model === selectedModel && suite.config.report !== false).at(-1)].filter(Boolean);
      if (!chosen.length) return requestedSuiteIds?.length ? { round: requestedSuiteIds, method: 'Pi Day/Night v1', day: [], night: [],
        incomplete: requestedSuiteIds.map(id => ({ model: 'unknown', suite_id: id, status: 'missing', reason: 'suite_id_not_found' })) } : null;
      if (requestedSuiteIds?.length && new Set(requestedSuiteIds).size !== requestedSuiteIds.length) throw new Error('Duplicate --suite-id values are not allowed');
      if (new Set(chosen.map(suite => suite.model)).size !== chosen.length) throw new Error('Select at most one --suite-id per model');
      selected = chosen.map(suite => ({ ...suite, runs: candidateRuns(db, suite) }));
    }
    const anchor = selected[0];
    const anchorRuns = anchor.runs.filter(Boolean);
    const anchorByPack = new Map(anchorRuns.map(row => [row.config.pack, row]));
    const hasSuitesTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='benchmark_suites'").get());
    const anchorFingerprint = new Map(rankingPacks.filter(pack => anchorByPack.has(pack)).map(pack => {
      const { run, config } = anchorByPack.get(pack);
      return [pack, { protocol: run.protocol, pi_version: run.pi_version, runner_hash: config.runner_hash,
        task_hashes: config.task_hashes, max_output_tokens: config.max_output_tokens,
        task_timeout_seconds: config.task_timeout_seconds,
        thinking_requested: config.thinking_requested, temperature: config.temperature, auto_retry: config.auto_retry,
        compaction: config.compaction, tools: config.tools, turn_limits: config.turn_limits,
        allow_live_web: config.allow_live_web, completion_threshold: config.completion_threshold,
        safety_tool_veto: config.safety_tool_veto }];
    }));
    const incomplete = [];
    const eligible = [];
    if (requestedSuiteIds) for (const id of requestedSuiteIds) if (!byId.has(id)) incomplete.push({ model: 'unknown', suite_id: id, status: 'missing', reason: 'suite_id_not_found' });
    for (const suite of selected) {
      const fail = reason => incomplete.push({ model: publicModel(suite.model), status: suite.status, reason });
      if (!composition) {
        const expected = suite.config.packs;
        if (!Array.isArray(expected) || expected.length !== 5 || !same(expected.map(row => row.pack), rankingPacks)
          || expected.some(row => (row.tasks?.length ?? 10) !== 10)
          || suite.config.plan_hash !== anchor.config.plan_hash
          || suite.config.run_budget_seconds !== anchor.config.run_budget_seconds
          || suite.config.task_timeout_seconds !== anchor.config.task_timeout_seconds) { fail('plan_or_budget_incomparable'); continue; }
        if (suite.status !== 'complete') { fail(`suite_${suite.status}`); continue; }
      }
      const runs = composition ? suite.runs.filter(Boolean) : suite.runs;
      if (composition && suite.runs.some(row => !row)) { fail('selected_run_missing_or_belongs_to_another_model_or_pack'); continue; }
      if (runs.length !== 5 || runs.some(({ run, config }) => run.status !== 'complete' || !rankingPacks.includes(config.pack))) { fail('missing_or_incomplete_pack'); continue; }
      const byPack = new Map(runs.map(row => [row.config.pack, row]));
      if (rankingPacks.some(pack => !byPack.has(pack))) { fail('missing_pack'); continue; }
      const contextWindows = new Set(runs.map(row => row.config.context_window));
      const contextSources = new Set(runs.map(row => row.config.context_source));
      const runnerHashes = new Set(runs.map(row => row.config.runner_hash));
      if (contextWindows.size !== 1 || contextSources.size !== 1 || runnerHashes.size !== 1
        || (composition && runs.some(({ config }) => config.task_timeout_seconds !== anchorFingerprint.get(config.pack)?.task_timeout_seconds))
        || (!composition && runs.some(row => row.config.task_timeout_seconds !== suite.config.task_timeout_seconds))
        || rankingPacks.some(pack => {
        const base = anchorFingerprint.get(pack);
        const { run, config } = byPack.get(pack);
        return !base || run.protocol !== base.protocol || run.pi_version !== base.pi_version
          || config.runner_hash !== base.runner_hash || !same(config.task_hashes, base.task_hashes)
          || ['max_output_tokens', 'task_timeout_seconds', 'thinking_requested', 'temperature', 'auto_retry', 'compaction', 'tools',
            'turn_limits', 'allow_live_web', 'completion_threshold', 'safety_tool_veto'].some(field => !same(config[field], base[field]));
      })) { fail('incomparable_protocol_tasks_or_missing_fingerprint'); continue; }
      let invalid = false;
      for (let i = 0; i < rankingPacks.length; i++) {
        const { run, config, tasks } = byPack.get(rankingPacks[i]);
        const expectedIds = Object.keys(config.task_hashes ?? {});
        if (tasks.length !== 10 || expectedIds.length !== 10 || !same(tasks.map(task => task.task_id).sort(), expectedIds.sort())
          || tasks.some(task => task.passed === null || task.passed === undefined || !Number.isFinite(task.elapsed_sec)
            || task.task_hash !== config.task_hashes[task.task_id]
            || (composition && ['time_limit', 'budget_exhausted', 'not_run_budget'].includes(task.outcome)))) { invalid = true; break; }
        if (composition && (!Number.isSafeInteger(config.run_budget_seconds) || config.run_budget_seconds < 1
          || tasks.reduce((sum, task) => sum + task.elapsed_sec, 0) >= config.run_budget_seconds)) { invalid = true; break; }
      }
      if (invalid) { fail('infrastructure_or_missing_task_result'); continue; }
      const codingRates = rankingPacks.slice(1).map(pack => byPack.get(pack).tasks.filter(task => task.passed === 1).length / 10);
      const claw = byPack.get(rankingPacks[0]);
      const clawPasses = claw.tasks.filter(task => task.passed === 1).length;
      const coding = codingRates.reduce((sum, rate) => sum + rate, 0) / 4;
      const agentic = clawPasses / 10;
      const allTasks = runs.flatMap(row => row.tasks);
      const times = allTasks.map(task => task.elapsed_sec).sort((a, b) => a - b);
      const failed = allTasks.filter(task => task.passed === 0);
      const reliabilityOutcomes = new Set(['time_limit', 'output_limit', 'turn_limit']);
      const completionScores = claw.tasks.filter(task => task.score !== null).map(task => task.score);
      const toolCalls = [];
      const toolErrors = [];
      const tokens = [];
      for (const { config, tasks } of runs) for (const task of tasks) {
        let evidence;
        try { evidence = JSON.parse(await readFile(task.artifact, 'utf8')); } catch { continue; }
        if (Array.isArray(evidence.tool_calls)) {
          if (config.pack === 'claw-full15') {
            toolCalls.push(evidence.tool_calls.length);
            toolErrors.push(evidence.tool_calls.filter(call => call.status === 400 || call.status === 422).length);
          }
        }
        const usage = (evidence.messages ?? []).filter(message => message.role === 'assistant').map(message => message.usage)
          .filter(value => Number.isSafeInteger(value?.input) && value.input >= 0 && Number.isSafeInteger(value?.output) && value.output >= 0);
        if (usage.length) tokens.push({ input: usage.reduce((sum, value) => sum + value.input, 0), output: usage.reduce((sum, value) => sum + value.output, 0) });
      }
      const activeTaskSeconds = allTasks.reduce((sum, task) => sum + task.elapsed_sec, 0);
      eligible.push({ model: publicModel(suite.model), suite_id: suite.suite_id ?? null,
        ...(composition ? {
          source_run_ids: suite.compositionRuns,
          source_suite_ids: Object.fromEntries(runs.map(row => [row.config.pack, row.config.suite_id ?? null])),
          source_suite_statuses: Object.fromEntries(runs.map(row => [row.config.pack, row.config.suite_id && hasSuitesTable
            ? db.prepare('SELECT status FROM benchmark_suites WHERE suite_id=?').get(row.config.suite_id)?.status ?? 'missing' : null])),
          run_budget_windows_seconds: Object.fromEntries(runs.map(row => [row.config.pack, row.config.run_budget_seconds])),
          task_timeout_windows_seconds: Object.fromEntries(runs.map(row => [row.config.pack, row.config.task_timeout_seconds])),
        } : {}),
        quality: 100 * Math.sqrt(coding * agentic), coding: coding * 100,
        agentic: agentic * 100, coding_passes: rankingPacks.slice(1).map(pack => `${byPack.get(pack).tasks.filter(task => task.passed === 1).length}/10`),
        claw_passes: `${clawPasses}/10`, approved_tasks: allTasks.filter(task => task.passed === 1).length,
        claw_completion_score: completionScores.length ? completionScores.reduce((a, b) => a + b, 0) / completionScores.length : null,
        claw_completion_tasks: completionScores.length, median_task_seconds: (times[24] + times[25]) / 2,
        total_trial_seconds: composition ? null : suite.finished_at && suite.started_at ? Math.max(0, (Date.parse(suite.finished_at) - Date.parse(suite.started_at)) / 1000) : null,
        active_task_seconds: activeTaskSeconds,
        failed_task_seconds: failed.reduce((sum, task) => sum + task.elapsed_sec, 0), failed_tasks: failed.length,
        reliability_outcomes: allTasks.filter(task => reliabilityOutcomes.has(task.outcome)).length,
        claw_tool_calls: toolCalls.length === 10 ? toolCalls.reduce((a, b) => a + b, 0) : null,
        claw_tool_errors: toolErrors.length === 10 ? toolErrors.reduce((a, b) => a + b, 0) : null,
        reported_input_tokens: tokens.length === 50 ? tokens.reduce((sum, value) => sum + value.input, 0) : null,
        reported_output_tokens: tokens.length === 50 ? tokens.reduce((sum, value) => sum + value.output, 0) : null });
    }
    const order = tie => {
      const rows = [...eligible].sort((a, b) => b.quality - a.quality || tie(a, b) || a.model.localeCompare(b.model));
      let rank = 0;
      return rows.map((row, index) => {
        if (!index || row.quality !== rows[index - 1].quality || tie(row, rows[index - 1]) !== 0) rank = index + 1;
        return { ...row, rank, order_status: 'provisório; repetir antes de tratar como definitivo' };
      });
    };
    const day = order((a, b) => a.median_task_seconds - b.median_task_seconds);
    const night = order((a, b) => b.approved_tasks - a.approved_tasks
      || a.reliability_outcomes - b.reliability_outcomes);
    return { round: composition ? [composition.round_id] : requestedSuiteIds?.length ? [...requestedSuiteIds] : selected.map(suite => suite.suite_id), method: 'Pi Day/Night v1',
      ...(composition ? { composition: { round_id: composition.round_id, sessions_are_separate: true,
        note: 'Runs são sessões independentes; não evidenciam autonomia contínua ou de longa duração. Janelas declaradas aparecem separadas e não são tratadas como equivalentes.' } } : {}),
      day, night, incomplete };
  } finally { db.close(); }
}

export async function exportReport(values) {
  if (!values.model || !values.output) throw new Error('--model and a fresh --output directory are required');
  if (values.composition && values.suiteIds?.length) throw new Error('--composition and --suite-id cannot be combined');
  const composition = values.composition ? validateComposition(JSON.parse(await readFile(resolve(values.composition), 'utf8'))) : undefined;
  const compositionModel = composition?.models.find(entry => entry.model === values.model);
  if (composition && !compositionModel) throw new Error('--model must be included in the composition manifest');
  const explicitlySelected = Boolean(composition || values.suiteIds?.length);
  const db = new DatabaseSync(resolve(values.db), { readOnly: true });
  let runs;
  let suites = [];
  let expectedPacks;
  try {
    let selectedRuns;
    if (composition) {
      expectedPacks = rankingPacks;
      selectedRuns = rankingPacks.map(pack => {
        const row = db.prepare('SELECT * FROM benchmark_runs WHERE run_id=? AND model=?').get(compositionModel.runs[pack], values.model);
        return row && JSON.parse(row.config_json).pack === pack ? row : null;
      }).filter(Boolean);
    } else if (values.suiteIds?.length) {
      const suiteRows = db.prepare('SELECT * FROM benchmark_suites WHERE model=? ORDER BY started_at,suite_id').all(values.model)
        .filter(suite => values.suiteIds.includes(suite.suite_id));
      suites = suiteRows.map(suite => {
        const config = JSON.parse(suite.config_json);
        const progress = JSON.parse(suite.progress_json);
        return { suite_id: suite.suite_id, status: suite.status, provider: suite.provider, model: publicModel(suite.model),
          plan_hash: config.plan_hash, run_budget_seconds: config.run_budget_seconds,
          packs: config.packs.map((entry, index) => ({ pack: entry.pack, tasks: entry.tasks ?? null, levels: entry.levels ?? null,
            exit_code: progress.find(row => row.index === index)?.exit_code ?? null,
            attempted: progress.some(row => row.index === index) })),
        };
      });
      expectedPacks = [...new Set(suiteRows.flatMap(suite => JSON.parse(suite.config_json).packs.map(entry => entry.pack)))];
      selectedRuns = db.prepare('SELECT * FROM benchmark_runs WHERE model=? ORDER BY started_at,run_id').all(values.model)
        .filter(run => values.suiteIds.includes(JSON.parse(run.config_json).suite_id));
    } else {
      selectedRuns = db.prepare('SELECT * FROM benchmark_runs WHERE model=? ORDER BY started_at,run_id').all(values.model);
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='benchmark_suites'").get()) {
        suites = db.prepare('SELECT * FROM benchmark_suites WHERE model=? ORDER BY started_at,suite_id').all(values.model).map(suite => {
          const config = JSON.parse(suite.config_json);
          const progress = JSON.parse(suite.progress_json);
          return { suite_id: suite.suite_id, status: suite.status, provider: suite.provider, model: publicModel(suite.model),
            plan_hash: config.plan_hash, run_budget_seconds: config.run_budget_seconds,
            packs: config.packs.map((entry, index) => ({ pack: entry.pack, tasks: entry.tasks ?? null, levels: entry.levels ?? null,
              exit_code: progress.find(row => row.index === index)?.exit_code ?? null,
              attempted: progress.some(row => row.index === index) })),
          };
        });
      }
    }
    runs = selectedRuns.map(run => {
      const config = JSON.parse(run.config_json);
      const tasks = db.prepare('SELECT task_id,outcome,passed,elapsed_sec,task_hash,score,artifact FROM benchmark_tasks WHERE run_id=? ORDER BY rowid').all(run.run_id);
      return {
        run_id: run.run_id, protocol: run.protocol, pi_version: run.pi_version, provider: run.provider, model: publicModel(run.model),
        pack: config.pack, status: run.status, started_at: run.started_at, finished_at: run.finished_at,
        suite_id: config.suite_id ?? null, runner_hash: config.runner_hash ?? null,
        declared_context: config.context_window, context_source: config.context_source,
        run_budget_seconds: config.run_budget_seconds ?? null, task_timeout_seconds: config.task_timeout_seconds ?? null,
        max_output_tokens_per_turn: config.max_output_tokens, thinking_requested: config.thinking_requested,
        tasks: tasks.map(({ artifact, ...task }) => ({ ...task, level: config.task_metadata?.[task.task_id]?.level ?? null,
          category: config.task_metadata?.[task.task_id]?.category ?? null,
          review: config.pack === 'vibe-coding' ? 'not-reviewed' : 'automated-verifier',
          reported_input_tokens: null, reported_output_tokens: null,
        })),
      };
    });
  } finally { db.close(); }
  if (!explicitlySelected) runs = runs.filter(run => !(run.pack === 'vibe-coding' && run.protocol === 'pi-vibe-v1'));
  if (!runs.length) throw new Error('No runs found for this model');
  const evidenceDb = new DatabaseSync(resolve(values.db), { readOnly: true });
  try {
    for (const run of runs) for (const task of run.tasks) {
      const row = evidenceDb.prepare('SELECT artifact FROM benchmark_tasks WHERE run_id=? AND task_id=?').get(run.run_id, task.task_id);
      let evidence;
      try { evidence = JSON.parse(await readFile(row.artifact, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const usage = (evidence.messages ?? []).filter(message => message.role === 'assistant').map(message => message.usage)
        .filter(value => value && Number.isSafeInteger(value.input) && value.input >= 0 && Number.isSafeInteger(value.output) && value.output >= 0);
      if (usage.length) {
        task.reported_input_tokens = usage.reduce((sum, value) => sum + value.input, 0);
        task.reported_output_tokens = usage.reduce((sum, value) => sum + value.output, 0);
      }
    }
  } finally { evidenceDb.close(); }
  const rankings = await loadRankings(values.db, values.model, values.suiteIds, composition);
  const report = { schema: 'ailocal-public-model-v1', model: publicModel(values.model), harness: 'Pi SDK',
    publication_review: 'required', legacy_policy: 'Historical multi-harness results remain legacy and are not pooled with Pi results.',
    suites, runs, ...(rankings ? { rankings } : {}) };
  const expectedCoverage = expectedPacks ?? ['workspace-smoke', 'humaneval-base10', 'mbpp-base10', 'lcb-v6-stdin10', 'bigcode-hard10', 'claw-quick5', 'claw-full15', 'dm-code30', 'vibe-coding'];
  const missing = expectedCoverage.filter(pack => !runs.some(run => run.pack === pack));
  report.coverage = { expected_packs: expectedCoverage, recorded_packs: [...new Set(runs.map(run => run.pack))], missing_packs: missing };
  const latestRuns = runs.filter((run, index) => !runs.slice(index + 1).some(other => other.pack === run.pack && other.protocol === run.protocol));
  const summary = latestRuns.map(run => {
    const evaluated = run.tasks.filter(task => task.passed !== null);
    const passed = evaluated.filter(task => task.passed === 1).length;
    const weighted = run.tasks.filter(task => task.score !== null);
    const result = run.pack === 'vibe-coding' ? `${run.tasks.filter(task => task.outcome === 'generated').length} / ${run.tasks.length} geradas · revisão pendente` : evaluated.length ? `${(100 * passed / evaluated.length).toFixed(1)}% · ${passed} / ${evaluated.length} aprovadas` : 'Não avaliado';
    const score = weighted.length ? `<small>Média da pontuação de conclusão: ${(weighted.reduce((sum, task) => sum + task.score, 0) / weighted.length).toFixed(2)} / 1 · ${weighted.length} avaliadas</small>` : '';
    return `<article class="metric"><div class="eyebrow">${escape(run.pack)}</div><strong>${escape(result)}</strong><small>${escape(run.protocol)} · ${run.tasks.length} tarefas registradas</small>${score}</article>`;
  }).join('');
  const suiteSummary = suites.map(suite => `<section><h2>Suíte · ${escape(suite.status)}</h2><p>Janela total: ${escape(suite.run_budget_seconds)} s, compartilhada entre todos os pacotes.</p><ul>${suite.packs.map(pack => `<li>${escape(pack.pack)}: ${pack.attempted ? 'execução iniciada' : 'não executado'}</li>`).join('')}</ul></section>`).join('');
  const rankingTable = (title, rows, profile) => `<section><h2>${title}</h2><p>${profile === 'day'
    ? 'Qualidade primeiro; empate exato usa menor mediana de tempo por tarefa. Mediana e total usam as mesmas 50 tarefas.'
    : 'Qualidade primeiro; empate exato usa mais aprovações nas 50 tarefas e depois menos time_limit, output_limit e turn_limit. Em composição, não mede produtividade sob janela compartilhada nem autonomia contínua. Tempo gasto em falhas e erros 400/422 explícitos de ferramenta Claw são diagnósticos.'}</p><div class="scroll"><table><thead><tr><th>Posição</th><th>Modelo</th><th>Qualidade</th><th>Coding (4×10)</th><th>Agentic Claw</th><th>Nota de conclusão Claw</th><th>Mediana/tarefa</th><th>Total trial/soma ativa</th><th>Janelas dos runs (s)</th><th>Teto/tarefa (s)</th><th>Tempo em falhas</th><th>Limites /50</th><th>Erros 400/422 Claw</th><th>Chamadas Claw</th><th>Tokens de entrada/saída</th></tr></thead><tbody>${rows.map(row => `<tr><td>${row.rank} · provisório</td><td>${escape(row.model)}<small>${row.source_run_ids ? escape(Object.entries(row.source_run_ids).map(([pack, id]) => `${pack}: ${id}`).join(' · ')) : ''}</small></td><td>${row.quality.toFixed(2)}</td><td>${row.coding.toFixed(2)}%<small>${escape(row.coding_passes.join(' · '))}</small></td><td>${row.agentic.toFixed(2)}%<small>${escape(row.claw_passes)} aprovadas; veto de segurança aplicado</small></td><td>${row.claw_completion_score === null ? 'indisponível' : row.claw_completion_score.toFixed(2) + ' / 1 · ' + row.claw_completion_tasks + '/10'}</td><td>${row.median_task_seconds.toFixed(2)} s</td><td>${row.total_trial_seconds === null ? row.active_task_seconds.toFixed(1) + ' s ativos' : row.total_trial_seconds.toFixed(1) + ' s'}</td><td>${row.run_budget_windows_seconds ? escape(Object.entries(row.run_budget_windows_seconds).map(([pack, seconds]) => `${pack} ${seconds}`).join(' · ')) : '—'}</td><td>${row.task_timeout_windows_seconds ? escape(Object.entries(row.task_timeout_windows_seconds).map(([pack, seconds]) => `${pack} ${seconds ?? 'sem teto'}`).join(' · ')) : '—'}</td><td>${row.failed_task_seconds.toFixed(1)} s · ${row.failed_tasks} tarefas</td><td>${row.reliability_outcomes} / 50</td><td>${row.claw_tool_errors ?? 'indisponível'}</td><td>${row.claw_tool_calls ?? 'indisponível'}</td><td>${row.reported_input_tokens ?? 'indisponível'} / ${row.reported_output_tokens ?? 'indisponível'}</td></tr>`).join('')}</tbody></table></div></section>`;
  const rankingSummary = rankings ? `<section><p>Rodada selecionada: ${rankings.round.map(escape).join(' · ')}${rankings.composition ? '<br>Runs independentes. Soma de tempo ativo por tarefa; janelas declaradas por run são visíveis e não representam um teto compartilhado. Composição não evidencia autonomia contínua ou de longa duração.' : ''}</p></section>${rankingTable('Ranking Pi · Day', rankings.day, 'day')}${rankingTable('Ranking Pi · Night', rankings.night, 'night')}${rankings.incomplete.length ? `<section><h2>Trials sem posição no ranking</h2><p>Infraestrutura, execução incompleta ou incompatibilidade não recebem nota zero.</p><ul>${rankings.incomplete.map(row => `<li>${escape(row.model)} · ${escape(row.suite_id)} · ${escape(row.status)} · ${escape(row.reason)}</li>`).join('')}</ul></section>` : ''}` : '';
  const tables = runs.map(run => `<section><h2>${escape(run.pack)} <span>${escape(run.protocol)}</span></h2>
    <p>Pi ${escape(run.pi_version)} · ${escape(run.provider)} · contexto declarado: ${escape(run.declared_context)} · rodada: ${escape(run.status)}</p>
    <p>Janela: ${run.run_budget_seconds === null ? 'sem teto global' : `${escape(run.run_budget_seconds)} s`} · teto por tarefa: ${run.task_timeout_seconds === null ? 'não definido' : `${escape(run.task_timeout_seconds)} s`}</p>
    <div class="scroll"><table><thead><tr><th>Tarefa</th><th>Nível</th><th>Resultado</th><th>Passou</th><th>Nota</th><th>Tempo total</th><th>Tokens de saída¹</th><th>Verificação</th></tr></thead><tbody>
    ${run.tasks.map(task => `<tr><td>${escape(task.task_id)}<small>${escape(task.task_hash)}</small></td><td>${escape(task.level)}</td><td>${escape(task.outcome)}</td><td>${task.passed === null ? 'não avaliado' : task.passed ? 'sim' : 'não'}</td><td>${escape(task.score)}</td><td>${escape(Number(task.elapsed_sec).toFixed(2))} s</td><td>${escape(task.reported_output_tokens)}</td><td>${task.review === 'not-reviewed' ? 'revisão pendente' : 'verificador automático'}</td></tr>`).join('')}
    </tbody></table></div></section>`).join('\n');
  const vibeNote = runs.some(run => run.pack === 'vibe-coding') ? ' As tarefas de vibe coding aguardam revis\u00e3o.' : '';
  const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>${escape(report.model)} · AILOCAL Benchmarks</title>
    <style>*{box-sizing:border-box}body{margin:0;background:#171717;color:#fafafa;font:16px/1.6 Inter,system-ui,sans-serif}main{max-width:1200px;margin:auto;padding:48px 24px}h1{font-size:clamp(32px,5vw,56px);letter-spacing:-.04em;line-height:1.1;margin:12px 0}h2{font-size:23px}h2 span{display:block;font:13px monospace;color:#a3a3a3}header,section{padding:28px;border:1px solid #2e2f2f;border-radius:10px;margin-bottom:18px;background:#1f1f1f}header p{max-width:85ch}.eyebrow{font:11px monospace;letter-spacing:.12em;text-transform:uppercase;color:#66b8ff}a{color:#339dff}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}.metric{padding:18px;border:1px solid #2e2f2f;border-radius:8px;background:#262626}.metric strong{display:block;margin:8px 0;font-size:20px}.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px}th,td{padding:12px;text-align:left;border-bottom:1px solid #2e2f2f;vertical-align:top}small{display:block;max-width:220px;overflow-wrap:anywhere;font:11px/1.5 monospace;color:#a3a3a3}footer{color:#a3a3a3;font-size:13px}</style>
    <main><header><div class="eyebrow">AILOCAL · MODELOS · Pi SDK</div><h1>${escape(report.model)}</h1>
    <p>Resultados separados por pacote, protocolo e orçamento. Gerar arquivos não comprova funcionamento ou qualidade visual.${vibeNote}</p>
    <p>Tempo esgotado e tarefas não executadas permanecem explícitos. Uma rodada finalizada não significa aprovação em todas as tarefas. Resultados históricos de outros harnesses são legacy e ficam fora desta comparação.</p>
    <a href="results.json">Baixar metadados dos resultados</a></header><section><h2>Visão geral</h2><p>Resultados por execução; protocolos e subconjuntos distintos não são somados.</p><div class="grid">${summary}</div>${missing.length ? `<p>Sem resultados registrados: ${missing.map(escape).join(', ')}.</p>` : ''}</section>${rankingSummary}${suiteSummary}${tables}
    <footer>¹ Tokens normalizados pelo Pi e informados pelo provedor; em interrupções, o uso pode estar incompleto. Tempo total inclui inicialização e verificação, não equivale a TPS de inferência. Exportação para revisão antes de publicação. Contexto declarado não comprova capacidade em contexto longo. Esta página não executa os apps gerados nem contém prompts, trajetórias ou testes privados.</footer></main></html>`;
  const directory = resolve(values.output);
  await mkdir(directory);
  await writeFile(join(directory, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  await writeFile(join(directory, 'index.html'), html);
  console.log('Public model report staged; review before publishing.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { db: { type: 'string', default: 'results.db' }, model: { type: 'string' }, output: { type: 'string' }, 'suite-id': { type: 'string', multiple: true }, composition: { type: 'string' } } });
  values.suiteIds = values['suite-id'];
  exportReport(values).catch(error => { console.error(error.message); process.exitCode = 2; });
}
