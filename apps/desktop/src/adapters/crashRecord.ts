import fs from 'node:fs/promises';
import path from 'node:path';

import { addCrash, type CrashRecord } from '../services/startupRecovery';

/** Keeps recent crash times in one small file. A storage problem is reported and never blocks recovery. */
export function createCrashRecord(file: string, onNotice: (message: string) => void): CrashRecord {
  const report = (error: unknown): void => onNotice(`Crash record unavailable: ${String(error)}`);
  return {
    async record() {
      // A missing or damaged record counts as no earlier crash.
      const stored = await fs
        .readFile(file, 'utf8')
        .then((text) => JSON.parse(text) as unknown)
        .catch(() => undefined);
      const { crashes, repeated } = addCrash(stored, Date.now());
      try {
        const temporary = `${file}.tmp`;
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await fs.writeFile(temporary, JSON.stringify(crashes), { mode: 0o600 });
        await fs.rename(temporary, file);
      } catch (error) {
        report(error);
      }
      return repeated;
    },
    clear: () => fs.rm(file, { force: true }).catch(report),
  };
}
