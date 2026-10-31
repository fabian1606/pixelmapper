// [DEBUG-flk1] Temporary flicker instrumentation — remove after diagnosis.
import { appendFileSync } from 'node:fs';

const LOG = '/private/tmp/claude-502/-Users-fabian-rafreider-Documents-projekte-pixelmapper/dcf5ce67-2b5e-4a37-b7ee-9392e4750a24/scratchpad/flicker.log';

export default defineEventHandler(async (event) => {
  const body = await readRawBody(event, 'utf8');
  if (body) appendFileSync(LOG, body + '\n');
  return 'ok';
});
