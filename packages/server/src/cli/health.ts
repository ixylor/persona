/** Asking a deployed server whether it is there. */
import { withTimeout } from '../async';
import { InvalidResponseError } from '../http';
import { isRecord } from '../validate';
import { CliError, httpClient, type Io } from './io';

const TRY_MS = 5000;
const FIRST_WAIT_MS = 500;
const LONGEST_WAIT_MS = 5000;

/** Reject unless the server at this address answers its health route. */
export async function checkHealth(io: Io, base: string): Promise<void> {
  await io.resolveHost(new URL(base).hostname);
  const response = await httpClient(io).get(`${base}/health`);
  const data = response.check().json();
  if (!isRecord(data) || Object.keys(data).length !== 1 || data.ok !== true)
    throw new InvalidResponseError('Unexpected /health response');
}

/** Wait until the server answers: a new address may take a while to be known everywhere. */
export async function waitForHealth(io: Io, base: string, seconds: number): Promise<void> {
  const deadline = io.now() + seconds * 1000;
  let wait = FIRST_WAIT_MS;
  for (let left = seconds * 1000; left > 0; left = deadline - io.now()) {
    try {
      await withTimeout(checkHealth(io, base), Math.min(left, TRY_MS));
      return;
    } catch {
      const rest = deadline - io.now();
      if (rest <= 0) break;
      await io.sleep(Math.min(wait, rest));
      wait = Math.min(wait * 2, LONGEST_WAIT_MS);
    }
  }
  throw new CliError(`Setup could not reach ${base}/health over HTTPS within ${seconds}s`);
}
