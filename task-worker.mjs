import { join } from 'node:path';
import { createRuntime, runTask } from './main.mjs';

process.once('message', async ({ task, values, python, secrets, temp }) => {
  try {
    const runtime = await createRuntime(values, join(temp, 'profile'));
    const model = runtime.getModel(values.provider, values.model);
    const result = await runTask(task, runtime, model, python, secrets, values['allow-live-web'], {
      temp, checkpoint: evidence => process.send({ type: 'checkpoint', evidence }),
    });
    process.send({ type: 'result', result }, () => { process.disconnect(); process.exit(0); });
  } catch {
    process.disconnect();
    process.exitCode = 2;
  }
});
