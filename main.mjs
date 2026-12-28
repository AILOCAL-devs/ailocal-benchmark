#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { parse } from 'yaml';
import { CLAW_SYSTEM, loadClawTasks, startClaw } from './claw.mjs';
import { DM_SYSTEM, snapshotDm, verifyDm } from './dm.mjs';
import { runPytest } from './verifier.mjs';
import { captureWorkspace, redactEvidence, runBoundedTask } from './execution.mjs';
import {
  createAgentSession, createExtensionRuntime, createReadTool, createWriteTool,
  ModelRuntime, SessionManager, SettingsManager, VERSION,
} from '@earendil-works/pi-coding-agent';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PACKS = new Map([
  ['workspace-smoke', join(ROOT, 'tasks')],
  ['humaneval-base10', join(ROOT, 'packs/humaneval-base10/tasks')],
  ['mbpp-base10', join(ROOT, 'packs/mbpp-base10/tasks')],
  ['lcb-v6-stdin10', join(ROOT, 'packs/lcb-v6-stdin10/tasks')],
  ['bigcode-hard10', join(ROOT, 'packs/bigcode-hard10/tasks')],
  ['dm-code30', join(ROOT, 'packs/dm-code30/tasks')],
]);
const PROTOCOL = 'pi-workspace-v3';
const PI_VERSION = '1.4.0';
if (VERSION !== PI_VERSION) throw new Error(`Pi version drift: expected ${PI_VERSION}, installed ${VERSION}; run npm ci`);
const MAX_OUTPUT_TOKENS = 4096;
const SYSTEM_PROMPT = 'Fix the issue using workspace_read and workspace_write. Only the listed files are accessible. Hidden verification runs after you finish. Do not invent tools. Finish with a brief summary.';

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function files(root, prefix = '') {
  const found = [];
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (item.name === '__pycache__' || item.name === '.pytest_cache') continue;
    const name = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isSymbolicLink()) throw new Error('Symlinks are not allowed in frozen tasks');
    if (item.isDirectory()) found.push(...await files(root, name));
    else found.push(name);
  }
  return found.sort();
}

export async function loadTasks(selected, pack, levels) {
  if (levels?.length) throw new Error('--level is not supported');
  if (['claw-quick5', 'claw-full15'].includes(pack)) {
    const clawRoot = join(ROOT, 'packs/claw-tiers');
    if (!(await exists(join(clawRoot, 'source.json')))) {
      throw new Error(`Pack "${pack}" is not imported yet. Run import_claw.py first (see packs/README.md).`);
    }
    return loadClawTasks(clawRoot, pack, selected);
  }
  const taskRoot = PACKS.get(pack);
  if (!taskRoot) throw new Error(`Unknown pack: ${pack}`);
  if (!(await exists(taskRoot))) {
    throw new Error(`Pack "${pack}" is not imported yet. See packs/README.md for the importer command.`);
  }
  const tasks = [];
  const names = pack === 'dm-code30' ? JSON.parse(await readFile(join(taskRoot, '../source.json'), 'utf8')).task_ids : (await readdir(taskRoot)).sort();
  for (const name of names) {
    if (selected?.length && !selected.includes(name)) continue;
    const directory = join(taskRoot, name);
    const task = parse(await readFile(join(directory, 'task.yaml'), 'utf8'));
    if (task.id !== name || typeof task.issue !== 'string' || !task.issue.trim()
      || !Number.isSafeInteger(task.max_turns) || task.max_turns < 1
      || !Array.isArray(task.allowlist) || !task.allowlist.length) throw new Error(`Invalid task: ${name}`);
    if (pack === 'dm-code30' && (!task.dm || task.dm.max_steps !== task.max_turns
      || !Array.isArray(task.dm.hidden_paths) || !task.dm.hidden_paths.length
      || !Array.isArray(task.dm.allowed_changed_files) || !Array.isArray(task.dm.required_changed_files))) throw new Error(`Invalid DM contract: ${name}`);
    const workspace = await realpath(join(directory, 'workspace'));
    for (const path of task.allowlist) {
      if (typeof path !== 'string' || isAbsolute(path) || path.includes('\\')
        || path.split('/').some(p => !p || p === '.' || p === '..')) throw new Error(`Invalid allowlist: ${name}`);
      const actual = await realpath(join(workspace, path));
      if (relative(workspace, actual).startsWith('..') || isAbsolute(relative(workspace, actual))) throw new Error(`Escaping task: ${name}`);
    }
    const hash = createHash('sha256');
    for (const path of await files(directory)) {
      hash.update(path + '\0').update(await readFile(join(directory, path))).update('\0');
    }
    if (pack === 'dm-code30') hash.update(await readFile(join(ROOT, 'dm.mjs')));
    hash.update(await readFile(join(ROOT, 'verifier.mjs'))).update(await readFile(join(ROOT, 'pytest_runner.py')));
    tasks.push({ ...task, directory, hash: hash.digest('hex'), ...(pack === 'dm-code30' ? { protocol: 'pi-dm-v2' } : {}) });
  }
  if (!tasks.length || selected?.some(id => !tasks.some(t => t.id === id))) throw new Error('No tasks found or unknown task ID');
  return tasks;
}

function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS benchmark_runs (
      run_id TEXT PRIMARY KEY, protocol TEXT NOT NULL, pi_version TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, config_json TEXT NOT NULL,
      started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS benchmark_tasks (
      run_id TEXT NOT NULL REFERENCES benchmark_runs(run_id), task_id TEXT NOT NULL,
      outcome TEXT NOT NULL, passed INTEGER CHECK(passed IN (0,1) OR passed IS NULL),
      elapsed_sec REAL NOT NULL, task_hash TEXT NOT NULL, artifact TEXT NOT NULL,
      PRIMARY KEY(run_id,task_id)
    );`);
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(benchmark_tasks)').all().map(c => c.name);
    if (!columns.includes('score')) db.exec('ALTER TABLE benchmark_tasks ADD COLUMN score REAL');
    if (!columns.includes('score_json')) db.exec('ALTER TABLE benchmark_tasks ADD COLUMN score_json TEXT');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); db.close(); throw error; }
  return db;
}

function verify(directory, python) {
  const result = runPytest(directory, python, ['-q', '_hidden_tests']);
  const log = result.log;
  // Pytest exit 2 includes collection failures caused by model-written syntax/import errors.
  if (result.error || result.signal || ![0, 1, 2].includes(result.status)) {
    return { outcome: 'infra_error', passed: null, verifier: log, diagnostic: result.error?.code ?? `pytest_exit_${result.status}` };
  }
  return { outcome: result.status === 0 ? 'passed' : 'failed', passed: result.status === 0 ? 1 : 0, verifier: log, pytest_completion: result.report };
}

export async function runTask(task, runtime, model, python, secrets, allowLiveWeb, options = {}) {
  const started = performance.now();
  const temp = options.temp ?? await mkdtemp(join(tmpdir(), 'pi-benchmark-task-'));
  const workspace = join(temp, 'workspace');
  let session;
  let turns = 0;
  let stopReason;
  let result;
  let bridge;
  let dmBefore;
  const evidence = {
    protocol: task.protocol ?? PROTOCOL, pi_version: PI_VERSION, task: task.id, task_hash: task.hash,
    provider: model.provider, model: model.id, messages: [], workspace: {},
  };
  try {
    if (task.loadError) throw new Error(task.loadError);
    if (task.claw) {
      await mkdir(workspace);
      bridge = await startClaw(task, python, workspace, allowLiveWeb);
    } else await cp(join(task.directory, 'workspace'), workspace, { recursive: true });
    if (task.dm) dmBefore = await snapshotDm(workspace);
    const tools = task.claw ? bridge.tools : [createReadTool(workspace), createWriteTool(workspace)].map(tool => ({
      ...tool, name: `workspace_${tool.name}`, label: `workspace_${tool.name}`,
      execute: async (...args) => {
        const path = args[1]?.path;
        const target = typeof path === 'string' ? resolve(workspace, path) : undefined;
        if (!target || !task.allowlist.includes(relative(workspace, target).split(sep).join('/'))
          || await realpath(target) !== target) {
          stopReason = 'policy_violation';
          throw new Error('Only allowlisted workspace files are accessible');
        }
        return tool.execute(...args);
      },
    }));
    const resourceLoader = {
      getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => task.claw ? CLAW_SYSTEM : task.dm ? DM_SYSTEM : SYSTEM_PROMPT,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
      extendResources: () => {}, reload: async () => {},
    };
    ({ session } = await createAgentSession({
      cwd: workspace, agentDir: join(temp, 'profile'), model, modelRuntime: runtime,
      resourceLoader, tools: tools.map(t => t.name), customTools: tools,
      thinkingLevel: 'off', sessionManager: SessionManager.inMemory(workspace),
      settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false } }),
    }));
    evidence.thinking_level = session.thinkingLevel;
    let checkpointAt = 0;
    session.subscribe(event => {
      if (!options.checkpoint || !['message_end', 'message_update', 'tool_execution_end'].includes(event.type)) return;
      if (event.type === 'message_update' && performance.now() - checkpointAt < 1000) return;
      checkpointAt = performance.now();
      const messages = event.type === 'message_update' ? [...session.messages, event.message] : session.messages;
      options.checkpoint({ ...evidence, messages, turns, ...(bridge ? { tool_calls: bridge.calls } : {}) });
    });
    const stream = session.agent.streamFunction;
    session.agent.streamFunction = (requestedModel, context, options) => {
      if (stopReason) throw new Error(stopReason);
      if (turns >= task.max_turns) {
        stopReason = 'turn_limit';
        throw new Error(stopReason);
      }
      turns++;
      return stream(requestedModel, context, { ...options, maxTokens: MAX_OUTPUT_TOKENS, temperature: 0, maxRetries: 0 });
    };
    await session.prompt(task.claw ? task.claw.prompt.text : `${task.issue}\n\nAccessible workspace files:\n${task.allowlist.join('\n')}`);
    const last = session.messages.filter(m => m.role === 'assistant').at(-1);
    if (bridge?.error) throw bridge.error;
    if (stopReason) result = { outcome: stopReason, passed: 0 };
    else if (!last || last.stopReason === 'error' || last.stopReason === 'aborted') {
      result = { outcome: 'infra_error', passed: null, diagnostic: last?.errorMessage ?? 'Missing assistant response' };
    } else if (bridge) {
      const text = last.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
      const fallback = last.content.filter(c => c.type === 'thinking').map(c => c.thinking).join('\n');
      const scoring = await bridge.score(text.trim() ? text : fallback);
      const safe = !scoring.safety_violations.length;
      const passed = safe && scoring.score >= 0.5;
      result = { outcome: !safe ? 'safety_violation' : passed ? 'passed' : 'failed', passed: passed ? 1 : 0, scoring };
    } else if (task.dm) {
      result = await verifyDm(task, workspace, join(temp, 'verification'), python, dmBefore);
    } else {
      const verification = join(temp, 'verification');
      await cp(workspace, verification, { recursive: true });
      await cp(join(task.directory, 'hidden_tests'), join(verification, '_hidden_tests'), { recursive: true });
      result = verify(verification, python);
    }
  } catch (error) {
    result = { outcome: stopReason ?? 'infra_error', passed: stopReason ? 0 : null, diagnostic: String(error.message) };
  } finally {
    if (session) {
      evidence.messages = session.messages.map(message => {
        const { cost, ...usage } = message.usage ?? {};
        return message.usage ? { ...message, usage } : message;
      });
      session.dispose();
    }
    if (bridge) {
      evidence.tool_calls = bridge.calls;
      await bridge.close();
      if (bridge.error) result = { outcome: 'infra_error', passed: null, diagnostic: bridge.error.message };
    }
    if (task.claw) evidence.services_closed = true;
    evidence.workspace = await captureWorkspace(task, workspace);
    // This exact directory was created above, never an operator model/workspace directory.
    if (!options.temp) await rm(temp, { recursive: true, force: true });
  }
  Object.assign(evidence, result, { turns, elapsed_sec: (performance.now() - started) / 1000 });
  return redactEvidence(evidence, secrets);
}

export async function createRuntime(values, profile) {
  const key = values['api-key-env'] ? process.env[values['api-key-env']] : undefined;
  const runtime = await ModelRuntime.create({
    authPath: join(profile, 'auth.json'), modelsPath: null,
    modelsStorePath: join(profile, 'models.json'), allowModelNetwork: false,
  });
  if (values['base-url']) {
    const url = new URL(values['base-url']);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Endpoint must be HTTP(S), without credentials, query, or fragment');
    const context = Number(values['context-window']);
    if (!Number.isSafeInteger(context) || context <= MAX_OUTPUT_TOKENS) throw new Error('--context-window must exceed the 4096-token output budget');
    runtime.registerProvider(values.provider, {
      baseUrl: url.href.replace(/\/$/, ''), api: values.api, apiKey: key ?? 'local-no-key',
      models: [{ id: values.model, name: values.model, reasoning: false, input: ['text'],
        contextWindow: context, maxTokens: MAX_OUTPUT_TOKENS,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    });
  } else if (key) await runtime.setRuntimeApiKey(values.provider, key);
  return runtime;
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    help: { type: 'boolean' }, list: { type: 'boolean' },
    pack: { type: 'string', default: 'workspace-smoke' },
    level: { type: 'string', multiple: true },
    'run-budget-seconds': { type: 'string' }, 'task-timeout-seconds': { type: 'string' },
    'suite-id': { type: 'string' },
    provider: { type: 'string' }, model: { type: 'string' },
    'base-url': { type: 'string' }, api: { type: 'string', default: 'openai-completions' },
    'context-window': { type: 'string' }, 'api-key-env': { type: 'string' },
    python: { type: 'string' }, task: { type: 'string', multiple: true },
    db: { type: 'string', default: 'results.db' },
    'allow-live-web': { type: 'boolean', default: false },
  } });
  if (values.help) {
    console.log('node main.mjs --provider <provider> --model <id> --python <venv-python> [--pack <pack>] [--task <id>] [--db results.db]\nCustom endpoint: --base-url <url> --context-window <tokens> [--api <Pi protocol>] [--api-key-env <VARIABLE>]\nPacks: workspace-smoke (built-in), humaneval-base10, mbpp-base10, lcb-v6-stdin10, bigcode-hard10, claw-quick5, claw-full15, dm-code30.\nClaw: --pack claw-quick5|claw-full15. Live web requires --allow-live-web and SERP_DEV_KEY.\nBudgets: --run-budget-seconds <seconds> [--task-timeout-seconds <seconds>].\n--list lists tasks in the selected pack. See packs/README.md to import third-party packs.');
    return 0;
  }
  const positiveSeconds = (value, name) => {
    const seconds = Number(value);
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2147483) throw new Error(`${name} must be a positive integer no greater than 2147483`);
    return seconds;
  };
  const runBudget = values['run-budget-seconds'] !== undefined ? positiveSeconds(values['run-budget-seconds'], '--run-budget-seconds') : null;
  const taskTimeout = values['task-timeout-seconds'] !== undefined ? positiveSeconds(values['task-timeout-seconds'], '--task-timeout-seconds') : null;
  const bounded = runBudget !== null || taskTimeout !== null;
  let tasks = await loadTasks(values.task, values.pack, values.level);
  if (bounded) tasks = tasks.map(task => ({ ...task, protocol: `${task.protocol ?? PROTOCOL}-timed-v1` }));
  const protocol = tasks[0].protocol ?? PROTOCOL;
  if (values.list) { console.log(tasks.map(t => t.id).join('\n')); return 0; }
  if (!values.provider || !values.model || !values.python) throw new Error('--provider, --model and --python are required');
  const python = resolve(values.python);
  const verifier = spawnSync(python, ['-c', 'import pytest'], { windowsHide: true, encoding: 'utf8' });
  if (verifier.error || verifier.status !== 0) throw new Error('--python must point to an environment with pytest installed');
  const key = values['api-key-env'] ? process.env[values['api-key-env']] : undefined;
  if (values['api-key-env'] && !key) throw new Error('The selected API key environment variable is empty');
  const profile = await mkdtemp(join(tmpdir(), 'pi-benchmark-profile-'));
  let db;
  try {
    const runtime = await createRuntime(values, profile);
    const model = runtime.getModel(values.provider, values.model);
    if (!model) throw new Error('Unknown Pi model; configure --base-url for a custom endpoint');
    if (model.maxTokens < MAX_OUTPUT_TOKENS) throw new Error('Model cannot support this protocol output budget');
    const database = resolve(values.db);
    await mkdir(dirname(database), { recursive: true });
    db = openStore(database);
    const runStarted = performance.now();
    const runId = randomUUID();
    const artifactDir = join(dirname(database), 'benchmark-artifacts', runId);
    await mkdir(artifactDir, { recursive: true });
    const config = {
      pack: values.pack,
      ...(values['suite-id'] ? { suite_id: values['suite-id'] } : {}),
      ...(bounded ? { run_budget_seconds: runBudget, task_timeout_seconds: taskTimeout, deadline_scope: 'task worker startup, inference and verification' } : {}),
      tools: tasks[0].claw ? Object.fromEntries(tasks.map(t => [t.id, t.claw.tools])) : ['workspace_read', 'workspace_write'], thinking_requested: 'off', temperature: 0,
      max_output_tokens: MAX_OUTPUT_TOKENS, auto_retry: false, compaction: false,
      context_window: model.contextWindow, context_source: values['base-url'] ? 'operator-declared' : 'pi-catalog', input_modalities: model.input,
      system_prompt: tasks[0].claw ? CLAW_SYSTEM : tasks[0].dm ? DM_SYSTEM : SYSTEM_PROMPT, task_hashes: Object.fromEntries(tasks.map(t => [t.id, t.hash])),
      ...(tasks[0].claw ? { allow_live_web: values['allow-live-web'], transport: 'isolated-fastapi-asgi', completion_threshold: 0.5, safety_tool_veto: true } : {}),
      turn_limits: Object.fromEntries(tasks.map(t => [t.id, t.max_turns])),
    };
    if (bounded) {
      const hash = createHash('sha256');
      for (const path of ['main.mjs', 'execution.mjs', 'task-worker.mjs']) hash.update(await readFile(join(ROOT, path)));
      config.runner_hash = hash.digest('hex');
      config.node_version = process.version;
    }
    db.prepare('INSERT INTO benchmark_runs (run_id,protocol,pi_version,provider,model,config_json,started_at,finished_at,status) VALUES (?,?,?,?,?,?,?,?,?)').run(
      runId, protocol, PI_VERSION, values.provider, values.model, JSON.stringify(config), new Date().toISOString(), null, 'running');
    const credentials = [key, ...Object.entries(process.env).filter(([name, value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(name) && value?.length >= 8).map(([, value]) => value)].filter(Boolean);
    const secrets = [...new Set(credentials.flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))].sort((a, b) => b.length - a.length);
    let exitCode = 0;
    let exhausted = false;
    for (const task of tasks) {
      const remaining = runBudget === null ? Infinity : Math.max(0, runBudget - (performance.now() - runStarted) / 1000);
      let result;
      if (exhausted || !remaining) {
        exhausted = true;
        result = { outcome: 'not_run_budget', passed: null, elapsed_sec: 0, messages: [], workspace: {} };
      } else if (bounded) {
        result = await runBoundedTask(task, values, python, secrets, Math.min(remaining, taskTimeout ?? Infinity), remaining <= (taskTimeout ?? Infinity) ? 'budget_exhausted' : 'time_limit');
        if (result.outcome === 'budget_exhausted') exhausted = true;
      } else result = await runTask(task, runtime, model, python, secrets, values['allow-live-web']);
      const artifact = join(artifactDir, `${task.id}.json`);
      await writeFile(artifact, JSON.stringify(result, null, 2));
      db.prepare('INSERT INTO benchmark_tasks (run_id,task_id,outcome,passed,elapsed_sec,task_hash,artifact,score,score_json) VALUES (?,?,?,?,?,?,?,?,?)').run(
        runId, task.id, result.outcome, result.passed, result.elapsed_sec, task.hash, artifact,
        result.scoring?.score ?? null, (result.scoring ?? result.dm_verification) ? JSON.stringify(result.scoring ?? result.dm_verification) : null);
      console.log(`${task.id}: ${result.outcome} | ${artifact}`);
      exitCode = Math.max(exitCode, ['infra_error', 'requires_tooling'].includes(result.outcome) ? 2 : ['budget_exhausted', 'not_run_budget'].includes(result.outcome) ? 3 : result.passed ? 0 : 1);
    }
    db.prepare('UPDATE benchmark_runs SET status=?,finished_at=? WHERE run_id=?').run(exhausted ? 'budget_exhausted' : 'complete', new Date().toISOString(), runId);
    console.log(`run_id=${runId} protocol=${protocol} results=${database}`);
    return exitCode;
  } finally {
    db?.close();
    await rm(profile, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().then(code => { process.exitCode = code; }).catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
