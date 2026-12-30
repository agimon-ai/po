import fs from 'node:fs';
import path from 'node:path';

import type { PoPrivateDocuments } from '@agimon-ai/po-contract';

/** Owner-only: what these documents describe is not secret, but it describes the machine. */
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** Best-effort removal: false when the file stays, which leaves it stale rather than fatal. */
function remove(file: string): boolean {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** This host's disk. Every call is synchronous so a caller's liveness check and write cannot interleave. */
export const nodePrivateDocuments: PoPrivateDocuments = {
  replace(target, text) {
    const temporary = `${target}.${String(process.pid)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
      fs.writeFileSync(temporary, text, { mode: PRIVATE_FILE_MODE });
      fs.renameSync(temporary, target);
      return true;
    } catch {
      remove(temporary);
      return false;
    }
  },
  remove,
  read(target) {
    try {
      return fs.readFileSync(target, 'utf8');
    } catch {
      return undefined;
    }
  },
  async readAsync(target) {
    try {
      return await fs.promises.readFile(target, 'utf8');
    } catch {
      return undefined;
    }
  },
};
