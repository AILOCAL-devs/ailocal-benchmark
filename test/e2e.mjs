// Failure modes: fake passes, missing evidence, leaked hidden tests/credentials,
// path escapes, allowed absolute SDK paths rejected, absolute hidden-test access,
// infinite turns, infra errors scored as model failures, suite budget/report leaks,
// and repo dependencies. Optional imported coding packs (HumanEval, MBPP, LCB,
// BigCodeBench) are automatically verified whenever present under packs/.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { access, cp, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const exists = path => access(path).then(() => true, () => false);
const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const python = process.env.BENCHMARK_PYTHON;
assert(python, 'Set BENCHMARK_PYTHON to the project venv Python');
const artifacts = process.env.BENCHMARK_E2E_DIR
  ? resolve(process.env.BENCHMARK_E2E_DIR)
  : await mkdtemp(join(tmpdir(), 'pi-benchmark-e2e-'));
await mkdir(artifacts, { recursive: true });
const isolated = join(artifacts, 'standalone');
await cp(source, isolated, { recursive: true, filter: p => !/(^|[\\/])(node_modules|artifacts|venv|\.venv|\.git|benchmark-artifacts)([\\/]|$)/.test(relative(source, p)) });
await cp(join(source, 'node_modules'), join(isolated, 'node_modules'), { recursive: true });
const database = join(artifacts, 'results.db');
const key = 'e2e-key-must-not-appear-in-artifacts';
let calls = 0;
const requests = [];
const credentialRequests = [];
const server = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  calls++;
  assert.equal(req.url, '/v1/chat/completions');
  const credential = req.headers.authorization?.slice(7);
  if (body.model.startsWith('credential-')) credentialRequests.push(credential);
  else assert.equal(req.headers.authorization, `Bearer ${key}`);
  assert(!raw.includes('def test_inclusive_max'), 'hidden test leaked');
  assert(!raw.includes('def test_original_mbpp_assertions'), 'MBPP hidden test leaked');
  assert(!raw.includes('private_cases.json.gz'), 'LCB hidden verifier leaked');
  assert(!raw.includes('test_original_bigcode_suite'), 'BigCode hidden verifier leaked');
  assert(!raw.includes('PERSONAL_RESOURCE_SENTINEL'), 'personal Pi resource leaked');
  if (body.model === 'infra-error' || body.model === 'credential-error') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: body.model === 'credential-error' ? `Rejected credential: ${credential}` : 'fixture provider unavailable' } }));
    return;
  }
  let tool;
  const usedTools = body.messages.some(m => m.role === 'tool');
  if (body.model === 'hang' && usedTools) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': waiting\n\n');
    return;
  }
  if (body.model === 'credential-echo' && !usedTools) {
    tool = { name: 'workspace_read', arguments: JSON.stringify({ path: 'clamp.py', [credential]: 'fixture-value' }) };
  } else if (body.model.startsWith('lcb-') && body.model !== 'lcb-empty' && !usedTools) {
    let code = "from pathlib import Path\nassert Path.cwd() != Path(__file__).resolve().parent\nmarker = Path('case-marker.txt')\nassert not marker.exists()\nmarker.write_text('seen')\nx = int(input())\nanswer = sum(i*j for i in range(1,10) for j in range(1,10) if i*j != x)\nprint(answer)\n";
    if (body.model === 'lcb-samples-only') code = "x = int(input())\nprint({1: 2024, 11: 2025, 24: 1929}.get(x, 0))\n";
    if (body.model === 'lcb-whitespace') code = code.replace('print(answer)', "print(answer, end=' \\n')");
    if (body.model === 'lcb-syntax') code = 'def broken syntax!\n';
    tool = { name: 'workspace_write', arguments: JSON.stringify({ path: 'solution.py', content: code }) };
  } else if (['human-oracle', 'mbpp-oracle', 'bigcode-oracle'].includes(body.model) && !usedTools) {
    const pack = body.model === 'human-oracle' ? 'humaneval-base10' : body.model === 'mbpp-oracle' ? 'mbpp-base10' : 'bigcode-hard10';
    const sourceId = raw.match(/(?:HumanEval|Mbpp|BigCodeBench)\/\d+/)?.[0];
    const oracles = JSON.parse(await readFile(join(isolated, `packs/${pack}/oracles.json`), 'utf8'));
    assert(sourceId && oracles[sourceId], 'Expected a frozen source task');
    tool = { name: 'workspace_write', arguments: JSON.stringify({ path: 'solution.py', content: oracles[sourceId] }) };
  } else if (body.model.startsWith('absolute-')) {
    const prompt = body.messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
    const cwd = prompt.match(/<cwd>\s*([\s\S]*?)\s*<\/cwd>/)?.[1];
    assert(cwd, 'Pi must advertise its workspace directory');
    const turns = body.messages.filter(m => m.role === 'tool').length;
    if (body.model === 'absolute-escape') {
      tool = { name: 'workspace_write', arguments: JSON.stringify({ path: resolve(cwd, '../escaped.txt'), content: 'escape' }) };
    } else if (body.model === 'absolute-hidden') {
      tool = { name: 'workspace_read', arguments: JSON.stringify({ path: join(cwd, '_hidden_tests/test_clamp.py') }) };
    } else if (turns === 0) {
      tool = { name: 'workspace_read', arguments: JSON.stringify({ path: join(cwd, 'clamp.py') }) };
    } else if (turns === 1) {
      tool = { name: 'workspace_write', arguments: JSON.stringify({ path: join(cwd, 'clamp.py'), content: 'def clamp(value, lo, hi):\n    return min(max(value, lo), hi)\n' }) };
    }
  } else if (body.model === 'exit-zero' && !usedTools) {
    tool = { name: 'workspace_write', arguments: JSON.stringify({ path: 'clamp.py', content: 'import os\nos._exit(0)\n' }) };
  } else if (['pass', 'syntax', 'hang'].includes(body.model) && !usedTools) {
    tool = { name: 'workspace_write', arguments: JSON.stringify({ path: 'clamp.py', content: body.model === 'syntax' ? 'def broken syntax!\n' : 'def clamp(value, lo, hi):\n    return min(max(value, lo), hi)\n' }) };
  } else if (body.model === 'escape') {
    tool = { name: 'workspace_write', arguments: JSON.stringify({ path: '../escaped.txt', content: 'escape' }) };
  } else if (body.model === 'hidden') {
    tool = { name: 'workspace_read', arguments: JSON.stringify({ path: '_hidden_tests/test_clamp.py' }) };
  } else if (body.model === 'loop') {
    tool = { name: 'workspace_read', arguments: JSON.stringify({ path: 'clamp.py' }) };
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = data => res.write(`data: ${JSON.stringify(data)}\n\n`);
  send({ id: 'fixture', object: 'chat.completion.chunk', model: body.model,
    choices: [{ index: 0, delta: { role: 'assistant', ...(tool ? { tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function', function: tool }] } : { content: body.model === 'credential-echo' ? `Echo: ${credential}; JSON: ${JSON.stringify(credential)}` : 'Done.' }) }, finish_reason: null }] });
  send({ id: 'fixture', object: 'chat.completion.chunk', model: body.model,
    choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
  res.end('data: [DONE]\n\n');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const profile = join(artifacts, 'personal-profile');
await mkdir(profile, { recursive: true });
await writeFile(join(profile, 'AGENTS.md'), 'PERSONAL_RESOURCE_SENTINEL');
const runScript = (script, args, environment = {}) => new Promise((accept, reject) => {
  const child = spawn(process.execPath, [join(isolated, script), ...args], {
    cwd: artifacts, env: { ...process.env, BENCHMARK_TEST_KEY: key, PI_CODING_AGENT_DIR: profile, ...environment },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', x => output += x);
  child.stderr.on('data', x => output += x);
  child.on('error', reject);
  child.on('close', code => accept({ code, output }));
});
const run = (args, environment = {}) => runScript('main.mjs', args, environment);
try {
  const integrity = join(artifacts, 'integrity');
  await mkdir(integrity);
  const integrityDatabase = join(integrity, 'results.db');
  const failures = [];
  for (const [index, secret] of ['fixture-"quoted-key', 'fixture-\\slash-key', 's!7', 'fixture-arbitrary-name-key', 'null', 'passed'].entries()) {
    const response = await run(['--provider', 'fixture', '--model', 'credential-echo',
      '--base-url', `http://127.0.0.1:${server.address().port}/v1`, '--context-window', '65536',
      '--api-key-env', 'MODEL_AUTH', '--python', python, '--task', 'issue-clamp-inclusive', '--db', integrityDatabase], { MODEL_AUTH: secret });
    assert.equal(credentialRequests.at(-1), secret, 'Selected credential must reach endpoint');
    assert.equal(response.code, 1, 'Credential redaction must preserve model-failure outcomes');
    await writeFile(join(integrity, `credential-${index}.log`), response.output);
    const check = new DatabaseSync(integrityDatabase);
    const row = check.prepare('SELECT artifact FROM benchmark_tasks ORDER BY rowid DESC LIMIT 1').get(); check.close();
    const evidence = JSON.parse(await readFile(row.artifact, 'utf8'));
    const text = evidence.messages.filter(m => m.role === 'assistant').flatMap(m => m.content.filter(c => c.type === 'text').map(c => c.text)).join('\n');
    if (text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1))) failures.push(`Credential ${index} leaked`);
    const args = evidence.messages.flatMap(m => m.content ?? []).filter(c => c.type === 'toolCall').map(c => c.arguments);
    if (args.some(a => Object.keys(a).includes(secret))) failures.push(`Credential ${index} leaked through JSON property name`);
  }
  const errorSecret = 'fixture-"error\\key';
  await run(['--provider', 'fixture', '--model', 'credential-error', '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
    '--context-window', '65536', '--api-key-env', 'MODEL_AUTH', '--python', python, '--task', 'issue-clamp-inclusive', '--db', integrityDatabase], { MODEL_AUTH: errorSecret });
  const premature = await run(['--provider', 'fixture', '--model', 'exit-zero', '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
    '--context-window', '65536', '--api-key-env', 'BENCHMARK_TEST_KEY', '--python', python, '--task', 'issue-clamp-inclusive', '--db', integrityDatabase]);
  const check = new DatabaseSync(integrityDatabase);
  const integrityRows = check.prepare('SELECT * FROM benchmark_tasks ORDER BY rowid').all(); check.close();
  const errorEvidence = JSON.parse(await readFile(integrityRows.at(-2).artifact, 'utf8'));
  if (errorEvidence.diagnostic?.includes(errorSecret) || errorEvidence.diagnostic?.includes(JSON.stringify(errorSecret).slice(1, -1))) failures.push('HTTP error credential leaked');
  if (premature.code !== 1 || integrityRows.at(-1).passed !== 0) failures.push('Early process exit incorrectly passed hidden verification');
  await writeFile(join(integrity, 'verification.json'), JSON.stringify({ status: failures.length ? 'failed' : 'passed', cases: integrityRows.length, failures }, null, 2));
  assert.deepEqual(failures, [], `Integrity regressions: ${integrity}`);

  const list = await run(['--list']);
  assert.equal(list.code, 0, list.output);
  assert(list.output.includes('issue-clamp-inclusive'));
  assert.equal(list.output.trim().split('\n').length, 5, 'Default pack stays frozen');
  assert.equal((await run(['--list', '--pack', '../tasks'])).code, 2);

  for (const model of ['pass', 'fail', 'infra-error', 'escape', 'hidden', 'loop', 'syntax', 'absolute-pass', 'absolute-escape', 'absolute-hidden']) {
    const result = await run([
      '--provider', 'fixture', '--model', model,
      '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
      '--context-window', '65536', '--api-key-env', 'BENCHMARK_TEST_KEY',
      '--python', python, '--task', 'issue-clamp-inclusive', '--db', database,
    ]);
    await writeFile(join(artifacts, `${model}.log`), result.output);
    assert.equal(result.code, ['pass', 'absolute-pass'].includes(model) ? 0 : model === 'infra-error' ? 2 : 1, result.output);
  }

  // Verify suite.mjs orchestration, automatic public HTML report and bounded timeout/budget handling.
  const suitePlan = join(artifacts, 'smoke-plan.json');
  await writeFile(suitePlan, JSON.stringify({ report: true, packs: [{ pack: 'workspace-smoke', tasks: ['issue-clamp-inclusive'] }] }));
  const suiteDb = join(artifacts, 'suite.db');
  const suiteRun = await runScript('suite.mjs', [
    '--plan', suitePlan, '--provider', 'fixture', '--model', 'pass',
    '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
    '--context-window', '65536', '--api-key-env', 'BENCHMARK_TEST_KEY',
    '--python', python, '--run-budget-seconds', '60', '--db', suiteDb,
  ]);
  assert.equal(suiteRun.code, 0, suiteRun.output);
  const sdb = new DatabaseSync(suiteDb, { readOnly: true });
  const suiteRow = sdb.prepare('SELECT suite_id, status FROM benchmark_suites').get();
  assert.equal(suiteRow.status, 'complete');
  sdb.close();
  const reportHtml = await readFile(join(artifacts, 'benchmark-reports', suiteRow.suite_id, 'index.html'), 'utf8');
  assert(reportHtml.includes('AILOCAL') && reportHtml.includes('issue-clamp-inclusive') && !reportHtml.includes(key) && !reportHtml.includes('<script'));

  const timeoutRun = await run([
    '--provider', 'fixture', '--model', 'hang',
    '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
    '--context-window', '65536', '--api-key-env', 'BENCHMARK_TEST_KEY',
    '--python', python, '--task', 'issue-clamp-inclusive', '--run-budget-seconds', '60', '--task-timeout-seconds', '3', '--db', suiteDb,
  ]);
  assert.equal(timeoutRun.code, 1, timeoutRun.output);
  const tdb = new DatabaseSync(suiteDb, { readOnly: true });
  const timeoutRow = tdb.prepare('SELECT outcome, passed FROM benchmark_tasks ORDER BY rowid DESC LIMIT 1').get();
  assert.equal(timeoutRow.outcome, 'time_limit');
  assert.equal(timeoutRow.passed, 0);
  tdb.close();

  const checkedPacks = ['workspace-smoke'];
  const db = new DatabaseSync(database);
  const baseRows = db.prepare('SELECT * FROM benchmark_tasks ORDER BY rowid').all();
  assert.equal(baseRows.length, 10);
  assert.equal(baseRows[0].outcome, 'passed');
  assert.equal(baseRows[1].outcome, 'failed');
  assert.equal(baseRows[2].outcome, 'infra_error');
  assert.equal(baseRows[2].passed, null);
  assert.equal(baseRows[3].outcome, 'policy_violation');
  assert.equal(baseRows[4].outcome, 'policy_violation');
  assert.equal(baseRows[5].outcome, 'turn_limit');
  assert.equal(baseRows[6].outcome, 'failed', 'invalid model-written Python is a model failure');
  assert.equal(baseRows[7].outcome, 'passed', 'Pi read/write tools accept allowed absolute paths');
  assert.equal(baseRows[8].outcome, 'policy_violation');
  assert.equal(baseRows[9].outcome, 'policy_violation');
  db.close();

  // Optional imported packs: verified automatically whenever present locally under packs/.
  for (const [packName, emptyModel, oracleModel] of [
    ['humaneval-base10', 'human-empty', 'human-oracle'],
    ['mbpp-base10', 'mbpp-empty', 'mbpp-oracle'],
  ]) {
    if (!(await exists(join(isolated, 'packs', packName, 'tasks')))) continue;
    checkedPacks.push(packName);
    const listed = await run(['--list', '--pack', packName]);
    assert.equal(listed.code, 0, listed.output);
    assert.equal(listed.output.trim().split(/\r?\n/).length, 10);
    for (const model of [emptyModel, oracleModel]) {
      const result = await run([
        '--provider', 'fixture', '--model', model, '--pack', packName,
        '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
        '--context-window', '65536', '--api-key-env', 'BENCHMARK_TEST_KEY',
        '--python', python, '--db', database,
      ]);
      await writeFile(join(artifacts, `${model}.log`), result.output);
      assert.equal(result.code, model.endsWith('-oracle') ? 0 : 1, result.output);
    }
  }

  if (await exists(join(isolated, 'packs/lcb-v6-stdin10/tasks'))) {
    checkedPacks.push('lcb-v6-stdin10');
    const lcbList = await run(['--list', '--pack', 'lcb-v6-stdin10']);
    assert.equal(lcbList.code, 0, lcbList.output);
    const lcbIds = lcbList.output.trim().split(/\r?\n/);
    assert.equal(lcbIds.length, 10);
    for (const model of ['lcb-empty', 'lcb-reference', 'lcb-samples-only', 'lcb-whitespace', 'lcb-syntax', 'lcb-missing-cases']) {
      const archive = join(isolated, 'packs/lcb-v6-stdin10/tasks', lcbIds[0], 'hidden_tests/private_cases.json.gz');
      if (model === 'lcb-missing-cases') await rename(archive, `${archive}.saved`);
      let result;
      try {
        result = await run([
          '--provider', 'fixture', '--model', model, '--pack', 'lcb-v6-stdin10',
          '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
          '--context-window', '65536', '--api-key-env', 'BENCHMARK_TEST_KEY',
          '--python', python, '--db', database,
          ...(model === 'lcb-empty' ? [] : ['--task', lcbIds[0]]),
        ]);
      } finally {
        if (model === 'lcb-missing-cases') await rename(`${archive}.saved`, archive);
      }
      await writeFile(join(artifacts, `${model}.log`), result.output);
      assert.equal(result.code, model === 'lcb-reference' ? 0 : model === 'lcb-missing-cases' ? 2 : 1, result.output);
    }
  }

  if (await exists(join(isolated, 'packs/bigcode-hard10/tasks'))) {
    checkedPacks.push('bigcode-hard10');
    const bigcodeList = await run(['--list', '--pack', 'bigcode-hard10']);
    assert.equal(bigcodeList.code, 0, bigcodeList.output);
    const bigcodeIds = bigcodeList.output.trim().split(/\r?\n/);
    assert.equal(bigcodeIds.length, 10);
    for (const model of ['bigcode-empty', 'bigcode-oracle', 'bigcode-missing-dependency']) {
      const requirements = join(isolated, 'packs/bigcode-hard10/tasks', bigcodeIds[0], 'hidden_tests/dependencies.json');
      const saved = await readFile(requirements);
      if (model === 'bigcode-missing-dependency') await writeFile(requirements, '["missing_benchmark_dependency_fixture"]');
      let result;
      try {
        result = await run([
          '--provider', 'fixture', '--model', model, '--pack', 'bigcode-hard10',
          '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
          '--context-window', '65536', '--api-key-env', 'BENCHMARK_TEST_KEY',
          '--python', python, '--db', database,
          ...(model === 'bigcode-missing-dependency' ? ['--task', bigcodeIds[0]] : []),
        ]);
      } finally { await writeFile(requirements, saved); }
      await writeFile(join(artifacts, `${model}.log`), result.output);
      assert.equal(result.code, model === 'bigcode-oracle' ? 0 : model === 'bigcode-missing-dependency' ? 2 : 1, result.output);
    }
  }

  const finalDb = new DatabaseSync(database, { readOnly: true });
  const allRows = finalDb.prepare('SELECT * FROM benchmark_tasks ORDER BY rowid').all();
  for (const row of allRows) {
    const evidence = JSON.parse(await readFile(row.artifact, 'utf8'));
    assert.equal(evidence.task, row.task_id);
    assert.equal(evidence.protocol, 'pi-workspace-v3');
    assert.equal(evidence.pi_version, '1.4.0');
    assert.equal(evidence.outcome, row.outcome);
    assert.equal(evidence.passed, row.passed);
    assert.equal(typeof evidence.task_hash, 'string');
    assert(!JSON.stringify(evidence).includes(key));
    assert(evidence.messages.filter(m => m.usage).every(m => !('cost' in m.usage)));
  }
  const runs = finalDb.prepare('SELECT * FROM benchmark_runs').all();
  assert(runs.every(r => r.status === 'complete'));
  assert(requests.every(r => r.model && (r.max_tokens ?? r.max_completion_tokens) === 4096));
  assert(!requests.some(r => 'min_p' in r || 'chat_template_kwargs' in r));
  finalDb.close();
  const summary = {
    status: 'passed',
    checked_packs: checkedPacks,
    cases: allRows.length,
    requests: calls,
    database,
    standalone: isolated,
    integrity: 'integrity/verification.json',
  };
  await writeFile(join(artifacts, 'verification.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
}
