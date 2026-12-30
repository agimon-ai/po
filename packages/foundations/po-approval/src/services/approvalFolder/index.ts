import type { PoApprovalPinnedArtifact } from '@agimon-ai/po-core/approval';

import type { ApprovalRecord } from '../approvalStore/type';
import type { ApprovalFolderOptions, ApprovalFolderService } from './type';

const SUMMARY_FILE = 'summary.md';
const REPORT_FILE = 'report.html';
const SLUG_MAX = 40;

function slug(title: string): string {
  const value = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/u, '');
  return value === '' ? 'approval' : value;
}

/** Deterministic `approvals/<YYYY-MM-DD>-<slug>-<id8>` for one approval. */
export function approvalFolderName(record: Pick<ApprovalRecord, 'id' | 'createdAt' | 'description'>): string {
  const date = new Date(record.createdAt).toISOString().slice(0, 10);
  const id8 =
    record.id
      .toLowerCase()
      .replace(/[^a-z0-9]/gu, '')
      .slice(0, 8) || 'request';
  return `approvals/${date}-${slug(record.description.title)}-${id8}`;
}

/** True when the record may own a folder: never for `ownerOnly` records such as escalations. */
export function approvalFolderAllowed(record: Pick<ApprovalRecord, 'description'>): boolean {
  return record.description.ownerOnly !== true;
}

function baseName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? 'file';
}

/** Whether a pin is copied into the folder: the report and assistant evidence only, never request pins. */
function copied(pin: PoApprovalPinnedArtifact): boolean {
  return pin.role === 'report' || pin.origin === 'assistant';
}

/**
 * The in-folder file name for each copied pin, by pin index. Pins already inside the folder keep their place and
 * colliding base names get a numeric suffix, so summary and copy agree.
 */
export function approvalFolderFiles(
  record: Pick<ApprovalRecord, 'artifactPins'>,
  folder: string,
): ReadonlyMap<number, string> {
  const files = new Map<number, string>();
  const taken = new Set<string>([SUMMARY_FILE]);
  const pins = record.artifactPins ?? [];
  pins.forEach((pin) => {
    if (pin.path.startsWith(`${folder}/`)) taken.add(pin.path.slice(folder.length + 1));
  });
  pins.forEach((pin, index) => {
    if (!copied(pin) || pin.path.startsWith(`${folder}/`)) return;
    let name = pin.role === 'report' ? REPORT_FILE : baseName(pin.path);
    if (taken.has(name)) {
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const extension = dot > 0 ? name.slice(dot) : '';
      let n = 2;
      while (taken.has(`${stem}-${n}${extension}`)) n += 1;
      name = `${stem}-${n}${extension}`;
    }
    taken.add(name);
    files.set(index, name);
  });
  return files;
}

const STATE_TEXT: Readonly<Record<ApprovalRecord['state'], string>> = {
  pending: 'Awaiting approval',
  approved: 'Approved, not run yet',
  running: 'Running',
  succeeded: 'Approved',
  failed: 'Approved, but it did not complete',
  denied: 'Rejected',
  withdrawn: 'Withdrawn by the assistant',
  cancelled: 'Cancelled',
  interrupted: 'Outcome uncertain',
};

const line = (value: string): string => value.replace(/\s+/gu, ' ').trim();

/** Human-readable `summary.md`. Lists digests and paths; never the raw `content` or the person's feedback. */
export function approvalSummaryMarkdown(record: ApprovalRecord, folder: string): string {
  const files = approvalFolderFiles(record, folder);
  const rows = (record.artifactPins ?? []).map((pin, index) => {
    const name = files.get(index);
    const where = name === undefined ? `original file \`${pin.path}\`` : `\`${name}\` (from \`${pin.path}\`)`;
    const kind = pin.role === 'report' ? 'Report' : pin.origin === 'assistant' ? 'Added by the assistant' : 'Request';
    return `- ${kind}: ${line(pin.label)}, ${where}, ${pin.sizeBytes} bytes, SHA-256 \`${pin.sha256}\``;
  });
  return [
    `# ${line(record.description.title)}`,
    '',
    ...(record.description.source === undefined ? [] : [`- Source: ${line(record.description.source)}`]),
    `- Status: ${STATE_TEXT[record.state]}`,
    `- Requested: ${new Date(record.createdAt).toISOString()}`,
    ...(record.decidedAt === undefined ? [] : [`- Decided: ${new Date(record.decidedAt).toISOString()}`]),
    `- Approval: ${record.id}`,
    '',
    '## Summary',
    '',
    line(record.description.summary ?? '') || 'No summary.',
    '',
    '## Files',
    '',
    ...(rows.length === 0 ? ['No pinned files.'] : rows),
    '',
    'Digests are the snapshots saved when each file was pinned. A file whose digest differs changed afterwards.',
    '',
  ].join('\n');
}

export function createApprovalFolderService(options: ApprovalFolderOptions): ApprovalFolderService {
  const { fs, fsContext } = options;
  const fail = (error: unknown): undefined => {
    options.onError?.(error);
    return undefined;
  };
  const directory = async (folder: string): Promise<string | undefined> => {
    const root = await options.artifactRoot();
    if (root === undefined) return undefined;
    const joined = await fs.joinPath([root, ...folder.split('/')], fsContext);
    if (!joined.ok) throw joined.error;
    return joined.value;
  };
  const file = async (dir: string, name: string): Promise<string> => {
    const joined = await fs.joinPath([dir, name], fsContext);
    if (!joined.ok) throw joined.error;
    return joined.value;
  };
  const writeSummary = async (record: ApprovalRecord, folder: string, dir: string): Promise<void> => {
    const written = await fs.writeFile(
      await file(dir, SUMMARY_FILE),
      approvalSummaryMarkdown(record, folder),
      fsContext,
    );
    if (!written.ok) throw written.error;
  };
  return {
    async ensure(record) {
      if (!approvalFolderAllowed(record)) return undefined;
      const folder = record.description.artifactFolder ?? approvalFolderName(record);
      try {
        const dir = await directory(folder);
        if (dir === undefined) return undefined;
        const created = await fs.createDir(dir, { recursive: true }, fsContext);
        if (!created.ok) throw created.error;
        await writeSummary(record, folder, dir);
        return folder;
      } catch (error) {
        return fail(error);
      }
    },
    async syncPins(record, folder, readPinBytes) {
      if (!approvalFolderAllowed(record)) return;
      try {
        const dir = await directory(folder);
        if (dir === undefined) return;
        for (const [pinIndex, name] of approvalFolderFiles(record, folder)) {
          try {
            const target = await file(dir, name);
            const exists = await fs.exists(target, fsContext);
            if (exists.ok && exists.value) continue;
            const bytes = await readPinBytes(pinIndex);
            if (bytes === undefined) continue;
            const written = await fs.writeFile(target, bytes, fsContext);
            if (!written.ok) throw written.error;
          } catch (error) {
            fail(error);
          }
        }
      } catch (error) {
        fail(error);
      }
    },
    async recordOutcome(record) {
      const folder = record.description.artifactFolder;
      if (folder === undefined || !approvalFolderAllowed(record)) return;
      try {
        const dir = await directory(folder);
        if (dir !== undefined) await writeSummary(record, folder, dir);
      } catch (error) {
        fail(error);
      }
    },
  };
}
