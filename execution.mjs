import { fork, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function redactEvidence(evidence, secrets) {
  evidence = { ...evidence, messages: evidence.messages?.map(message => {
    if (!message.usage) return message;
    const { cost, ...usage } = message.usage;
    return { ...message, usage };
  }) };
  const scrub = value => {
    if (typeof value === 'string') {
      for (const secret of secrets) value = value.replaceAll(secret, '[REDACTED]');
      return value;
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), scrub(item)]));
    return value;
  };
  const metadata = new Set(['protocol', 'pi_version', 'task', 'task_hash', 'provider', 'model', 'thinking_level',
    'outcome', 'passed', 'turns', 'elapsed_sec', 'services_closed', 'scoring', 'dm_verification', 'pytest_completion']);
  return Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(evidence))).map(([name, value]) => [name, metadata.has(name) ? value : scrub(value)]));
}

export async function captureWorkspace(task, workspace) {
  const result = {};
  if (task.native) return result;
  let paths = task.allowlist ?? [];
  for (const path of paths) {
    try { result[path] = await readFile(join(workspace, path), 'utf8'); }
    catch { result[path] = null; }
  }
  return result;
}

export async function runBoundedTask(task, values, python, secrets, seconds, timeoutOutcome) {
  const started = performance.now();
  const temp = await mkdtemp(join(tmpdir(), 'pi-bounded-task-'));
  await mkdir(join(temp, 'profile'));
  let evidence = { protocol: task.protocol, pi_version: '1.4.0', task: task.id, task_hash: task.hash,
    provider: values.provider, model: values.model, messages: [], workspace: {}, turns: 0 };
  let timedOut = false;
  let timer;
  try {
    const result = await new Promise((accept, reject) => {
      const child = fork(new URL('./task-worker.mjs', import.meta.url), [], {
        windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let final;
      child.on('message', message => {
        if (message.type === 'checkpoint') evidence = message.evidence;
        else if (message.type === 'result') final = message.result;
      });
      child.on('error', reject);
      child.on('close', () => {
        clearTimeout(timer);
        accept(timedOut ? null : final ?? { ...evidence, outcome: 'infra_error', passed: null, diagnostic: 'Task worker exited without a result' });
      });
      timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else { try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') reject(error); } }
      }, seconds * 1000);
      child.send({ task, values, python, secrets, temp });
    });
    if (result) return { ...result, elapsed_sec: (performance.now() - started) / 1000 };
    evidence.workspace = await captureWorkspace(task, join(temp, 'workspace'));
    return redactEvidence({ ...evidence, outcome: timeoutOutcome, passed: timeoutOutcome === 'time_limit' && !task.vibe ? 0 : null,
      elapsed_sec: (performance.now() - started) / 1000 }, secrets);
  } finally {
    clearTimeout(timer);
    // Only the exact harness-created temporary directory, never model stores.
    await rm(temp, { recursive: true, force: true });
  }
}
