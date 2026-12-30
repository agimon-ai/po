import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { onTestFinished } from 'vitest';

/** A private, disposable host-control endpoint for the built stdio CLI. */
export async function registryEnvironment(home: string) {
  const hostControlToken = randomBytes(32).toString('hex');
  const server = createServer((req, res) => {
    req.resume();
    if (req.headers['x-po-host-control'] !== hostControlToken) {
      res.writeHead(403).end();
      return;
    }
    switch (req.url) {
      case '/api/registry/v1/lease/lookup':
        res.end(JSON.stringify({ lease: null }));
        break;
      case '/api/registry/v1/process/register':
        res.end(JSON.stringify({ leaseId: randomUUID(), generation: 1 }));
        break;
      case '/api/registry/v1/process/release':
        res.end(JSON.stringify({ released: true }));
        break;
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing registry address');
  const agent = join(home, 'agent');
  await mkdir(join(agent, 'server'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(agent, 'server', 'host-control.json'),
    JSON.stringify({ hostControlToken, bootId: randomUUID(), port: address.port }),
    { mode: 0o600 },
  );
  return { HOME: home, PO_HOME: home, PI_CODING_AGENT_DIR: agent };
}
