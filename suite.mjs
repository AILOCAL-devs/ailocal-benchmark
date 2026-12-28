import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { loadTasks, main as runPack } from './main.mjs';
import { exportReport } from './export.mjs';

async function main() {
  const options = Object.fromEntries(['plan', 'provider', 'model', 'base-url', 'api', 'context-window', 'api-key-env', 'python', 'db', 'run-budget-seconds', 'task-timeout-seconds'].map(name => [name, { type: 'string' }]));
  const { values } = parseArgs({ options });
  if (!values.plan || !values.provider || !values.model) throw new Error('--plan, --provider and --model are required');
  const budget = Number(values['run-budget-seconds'] ?? 28800);
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 2147483) throw new Error('Invalid run budget');
  if (values['task-timeout-seconds'] !== undefined) {
    const taskTimeout = Number(values['task-timeout-seconds']);
    if (!Number.isSafeInteger(taskTimeout) || taskTimeout < 1 || taskTimeout > 2147483) throw new Error('Invalid task timeout');
  }
  const plan = JSON.parse(await readFile(resolve(values.plan), 'utf8'));
  if (!Array.isArray(plan.packs) || !plan.packs.length || Object.keys(plan).some(key => !['packs', 'report'].includes(key))
    || (plan.report !== undefined && typeof plan.report !== 'boolean')) throw new Error('Plan requires a nonempty packs array and optional boolean report');
  if (!values.python) throw new Error('--python is required');
  for (const entry of plan.packs) {
    if (Object.keys(entry).some(key => !['pack', 'tasks', 'levels'].includes(key)) || typeof entry.pack !== 'string'
      || ['tasks', 'levels'].some(key => entry[key] !== undefined && (!Array.isArray(entry[key]) || !entry[key].length || entry[key].some(value => typeof value !== 'string')))) throw new Error('Invalid suite entry');
    await loadTasks(entry.tasks, entry.pack, entry.levels);
  }
  const database = resolve(values.db ?? 'results.db');
  await mkdir(dirname(database), { recursive: true });
  const db = new DatabaseSync(database);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS benchmark_suites (
      suite_id TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL,
      config_json TEXT NOT NULL, progress_json TEXT NOT NULL,
      started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL
    );`);
  const id = randomUUID();
  const config = { ...plan, plan_hash: createHash('sha256').update(JSON.stringify(plan)).digest('hex'), run_budget_seconds: budget, task_timeout_seconds: values['task-timeout-seconds'] ? Number(values['task-timeout-seconds']) : null };
  const progress = [];
  const started = performance.now();
  db.prepare('INSERT INTO benchmark_suites VALUES (?,?,?,?,?,?,?,?)').run(id, values.provider, values.model, JSON.stringify(config), '[]', new Date().toISOString(), null, 'running');
  let exitCode = 0;
  let status = 'complete';
  let failure;
  let recorded = false;
  try {
    for (const entry of plan.packs) {
      const remaining = Math.floor(budget - (performance.now() - started) / 1000);
      if (remaining < 1) { status = 'budget_exhausted'; exitCode = 3; break; }
      const args = ['--pack', entry.pack, '--db', database, '--suite-id', id, '--run-budget-seconds', String(remaining)];
      for (const name of ['provider', 'model', 'base-url', 'api', 'context-window', 'api-key-env', 'python', 'task-timeout-seconds']) {
        if (values[name] !== undefined) args.push(`--${name}`, values[name]);
      }
      for (const task of entry.tasks ?? []) args.push('--task', task);
      for (const level of entry.levels ?? []) args.push('--level', level);
      progress.push({ index: progress.length, pack: entry.pack, exit_code: null });
      db.prepare('UPDATE benchmark_suites SET progress_json=? WHERE suite_id=?').run(JSON.stringify(progress), id);
      const code = await runPack(args);
      exitCode = Math.max(exitCode, code);
      progress.at(-1).exit_code = code;
      db.prepare('UPDATE benchmark_suites SET progress_json=? WHERE suite_id=?').run(JSON.stringify(progress), id);
      if (code === 3) { status = 'budget_exhausted'; break; }
    }
  } catch (error) {
    status = 'infra_error';
    failure = error;
  } finally {
    if (status === 'complete' && exitCode === 2) status = 'complete_with_errors';
    db.prepare('UPDATE benchmark_suites SET status=?,finished_at=? WHERE suite_id=?').run(status, new Date().toISOString(), id);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='benchmark_runs'").get()) {
      recorded = Boolean(db.prepare("SELECT 1 FROM benchmark_runs WHERE json_extract(config_json, '$.suite_id')=? LIMIT 1").get(id));
    }
    db.close();
  }
  console.log(`suite_id=${id} status=${status}`);
  if (recorded && plan.report !== false) {
    const reports = join(dirname(database), 'benchmark-reports');
    await mkdir(reports, { recursive: true });
    const output = join(reports, id);
    await exportReport({ db: database, model: values.model, output, suiteIds: [id] });
    console.log(`report=${join(output, 'index.html')}`);
  }
  if (failure) throw failure;
  return exitCode;
}

main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 2; });
