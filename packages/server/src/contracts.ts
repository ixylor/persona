/** JSON schemas of the routes, shared with the browser packages. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import errorBody from '../../../contracts/error-body.json';
import heartbeatRequest from '../../../contracts/heartbeat-request.json';
import heartbeatResponse from '../../../contracts/heartbeat-response.json';
import sayRequest from '../../../contracts/say-request.json';
import sessionGet from '../../../contracts/session-get.json';
import sessionGrant from '../../../contracts/session-grant.json';
import transcriptTurn from '../../../contracts/transcript-turn.json';
import turnRequest from '../../../contracts/turn-request.json';
import turnResponse from '../../../contracts/turn-response.json';

export const SCHEMAS: Readonly<Record<string, object>> = {
  'session-grant': sessionGrant,
  'error-body': errorBody,
  'transcript-turn': transcriptTurn,
  'session-get': sessionGet,
  'turn-request': turnRequest,
  'turn-response': turnResponse,
  'heartbeat-request': heartbeatRequest,
  'heartbeat-response': heartbeatResponse,
  'say-request': sayRequest,
};

/** Write every schema to a folder, which is made when it does not exist. */
export function exportContracts(directory: string): void {
  mkdirSync(directory, { recursive: true });
  for (const [name, schema] of Object.entries(SCHEMAS))
    writeFileSync(join(directory, `${name}.json`), `${JSON.stringify(schema, null, 2)}\n`);
}
