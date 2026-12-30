import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { nodeAttachmentFiles } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { readSessionAttachment, sessionAttachmentRoot, writeSessionAttachment } from '../src/exports/attachments';

const SESSION_ID = 'session-1';
const OTHER_SESSION_ID = 'other-session';
const REPORT = 'report.pdf';
const FALLBACK_NAME = 'file';
const PERMISSION_MASK = 0o777;
const PRIVATE_DIRECTORY_MODE = 0o700;
const MAX_NAME_BYTES = 200;

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function agentEnvironment() {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-attachments-'));
  directories.push(agentDir);
  return { environment: { PI_CODING_AGENT_DIR: agentDir }, homeDirectory: agentDir, path };
}

describe('session attachments', () => {
  it('resolves relative settings under the admitted Windows home', () => {
    const host = { environment: { PO_HOME: 'data' }, homeDirectory: 'C:\\Users\\a', path: path.win32 };
    expect(sessionAttachmentRoot(SESSION_ID, host)).toBe('C:\\Users\\a\\data\\agent\\po-attachments\\session-1');
  });

  it('stores each attachment privately under its own directory', async () => {
    const host = agentEnvironment();
    const stored = await writeSessionAttachment(SESSION_ID, REPORT, Buffer.from('%PDF'), host, nodeAttachmentFiles);

    const root = path.join(host.environment.PI_CODING_AGENT_DIR, 'po-attachments', SESSION_ID);
    expect(sessionAttachmentRoot(SESSION_ID, host)).toBe(root);
    expect(path.dirname(path.dirname(stored.path))).toBe(root);
    expect(path.basename(stored.path)).toBe(REPORT);
    expect(stored).toMatchObject({ name: REPORT, size: 4, mimeType: 'application/pdf' });
    expect(fs.readFileSync(stored.path, 'utf8')).toBe('%PDF');
    expect(fs.statSync(stored.path).mode & PERMISSION_MASK).toBe(0o600);
    expect(fs.statSync(path.dirname(stored.path)).mode & PERMISSION_MASK).toBe(PRIVATE_DIRECTORY_MODE);
    expect(fs.statSync(root).mode & PERMISSION_MASK).toBe(PRIVATE_DIRECTORY_MODE);
    expect(fs.readdirSync(path.dirname(stored.path))).toEqual([REPORT]);
  });

  it('sanitises names so they stay one plain file name', async () => {
    const host = agentEnvironment();
    const name = async (raw: string) =>
      (await writeSessionAttachment(SESSION_ID, raw, Buffer.from('x'), host, nodeAttachmentFiles)).name;

    expect(await name('../a/b\\c\u0001\u007f.txt')).toBe('abc.txt');
    expect(await name('..')).toBe(FALLBACK_NAME);
    expect(await name('.')).toBe(FALLBACK_NAME);
    expect(await name('')).toBe(FALLBACK_NAME);
    expect(await name('/\\\u0000')).toBe(FALLBACK_NAME);
    expect(await name('.env')).toBe('env');
    expect(await name('unknown.bin')).toBe('unknown.bin');
    expect(
      (await writeSessionAttachment(SESSION_ID, 'x.unknown', Buffer.from('x'), host, nodeAttachmentFiles)).mimeType,
    ).toBe('application/octet-stream');
    const long = await name(`${'é'.repeat(300)}.pdf`);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(MAX_NAME_BYTES);
    expect(long.length).toBeLessThanOrEqual(MAX_NAME_BYTES);
    expect(long.startsWith('é')).toBe(true);
  });

  it('refuses session ids that would name a parent directory', async () => {
    const host = agentEnvironment();
    for (const sessionId of ['', '.', '..']) {
      expect(() => sessionAttachmentRoot(sessionId, host)).toThrow();
      await expect(
        writeSessionAttachment(sessionId, 'a.txt', Buffer.from('x'), host, nodeAttachmentFiles),
      ).rejects.toThrow();
    }
    expect(sessionAttachmentRoot('../escape', host)).toBe(
      path.join(host.environment.PI_CODING_AGENT_DIR, 'po-attachments', '.._escape'),
    );
    expect(fs.readdirSync(host.environment.PI_CODING_AGENT_DIR)).toEqual([]);
  });

  it('refuses attachments on a host without private upload storage', async () => {
    const host = agentEnvironment();
    await expect(writeSessionAttachment(SESSION_ID, 'a.txt', Buffer.from('x'), host, undefined)).rejects.toThrow(
      'unsupported',
    );
    expect(fs.readdirSync(host.environment.PI_CODING_AGENT_DIR)).toEqual([]);
  });

  it('sweeps attachment directories older than seven days on every write', async () => {
    const host = agentEnvironment();
    const old = await writeSessionAttachment(
      OTHER_SESSION_ID,
      'old.txt',
      Buffer.from('old'),
      host,
      nodeAttachmentFiles,
    );
    const fresh = await writeSessionAttachment(
      OTHER_SESSION_ID,
      'fresh.txt',
      Buffer.from('fresh'),
      host,
      nodeAttachmentFiles,
    );
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.dirname(old.path), eightDaysAgo, eightDaysAgo);

    await writeSessionAttachment(SESSION_ID, 'new.txt', Buffer.from('new'), host, nodeAttachmentFiles);

    expect(fs.existsSync(path.dirname(old.path))).toBe(false);
    expect(fs.readFileSync(fresh.path, 'utf8')).toBe('fresh');
  });

  it('reads a stored attachment back through the host, contained to its session', async () => {
    const host = agentEnvironment();
    const stored = await writeSessionAttachment(SESSION_ID, REPORT, Buffer.from('%PDF-1.7'), host, nodeAttachmentFiles);
    const content = await readSessionAttachment(SESSION_ID, stored.path, host, nodeAttachmentFiles);
    expect(content).toMatchObject({ status: 200, size: 8, mimeType: 'application/pdf' });
    expect(Buffer.from(content!.bytes).toString('utf8')).toBe('%PDF-1.7');
    expect(await readSessionAttachment(SESSION_ID, stored.path, host, nodeAttachmentFiles, 'bytes=0-3')).toMatchObject({
      status: 206,
      range: { start: 0, end: 3 },
    });
    expect(await readSessionAttachment(OTHER_SESSION_ID, stored.path, host, nodeAttachmentFiles)).toBeUndefined();
    await expect(
      readSessionAttachment(SESSION_ID, stored.path, host, { store: nodeAttachmentFiles.store }),
    ).rejects.toThrow('unsupported');
    await expect(readSessionAttachment(SESSION_ID, stored.path, host, undefined)).rejects.toThrow('unsupported');
  });
});
