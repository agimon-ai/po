import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
const memberSpecs: ReadonlyMap<string, { readonly doc: string; readonly input: string; readonly details?: string }> =
  new Map([
    [
      'find',
      {
        details: '{ truncation?: FilesTruncation; resultLimitReached?: number }',
        doc: 'Find files matching a glob pattern (e.g. "*.ts"). Defaults to cwd.',
        input: 'pattern: string; path?: string; limit?: number',
      },
    ],
    [
      'ls',
      {
        details: '{ truncation?: FilesTruncation; entryLimitReached?: number }',
        doc: 'List directory entries. Defaults to cwd.',
        input: 'path?: string; limit?: number',
      },
    ],
    [
      'read',
      {
        details: '{ truncation?: FilesTruncation }',
        doc: 'Read a file with hashline anchors (@file <path>#<hash>, lines "<line>#<tag>|..."). For text use result.content[0]?.text, not result.slice(). offset is the first line (1-based), limit is the line count.',
        input: 'path: string; offset?: number; limit?: number',
      },
    ],
    [
      'write',
      {
        doc: 'Create a new file or replace an entire file.',
        input: 'path: string; content: string',
      },
    ],
    [
      'grep',
      {
        details:
          '{ truncation?: FilesTruncation; matchLimitReached?: number; linesTruncated?: boolean; truncated?: boolean }',
        doc: 'Search file contents by regex or literal text; returns matching lines with hashline anchors.',
        input:
          'pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number',
      },
    ],
    [
      'edit',
      {
        details:
          '{ diff?: string; patch?: string; firstChangedLine?: number; failure?: { kind: string; reason: string } }',
        doc: 'Apply non-overlapping hashline range edits from one read/grep/edit/write snapshot. Both from and to are required inclusive "line#tag" anchors (e.g. "5#abc"); omit content or pass null/"" to delete lines. edits must be non-empty.',
        input: 'path: string; hash: string; edits: { from: string; to: string; content?: string | null }[]',
      },
    ],
  ]);

interface ObjectSchemaInfo {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required: ReadonlySet<string>;
}

export function inspectObjectSchema(schema: unknown): ObjectSchemaInfo | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  const record = schema as Record<string, unknown>;
  if (record.type !== 'object' || !record.properties || typeof record.properties !== 'object') return undefined;
  const required = new Set<string>(
    Array.isArray(record.required) ? record.required.filter((key): key is string => typeof key === 'string') : [],
  );
  return { properties: record.properties as Readonly<Record<string, unknown>>, required };
}

function formatTypeBoxType(schema: unknown): string | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  const record = schema as Record<string, unknown>;
  if ('const' in record) {
    const val = record.const;
    if (typeof val === 'string') return JSON.stringify(val);
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    if (val === null) return 'null';
    return undefined;
  }
  if (Array.isArray(record.enum) && record.enum.length > 0) {
    const parts: string[] = [];
    for (const item of record.enum) {
      if (typeof item === 'string') parts.push(JSON.stringify(item));
      else if (typeof item === 'number' || typeof item === 'boolean') parts.push(String(item));
      else if (item === null) parts.push('null');
      else return undefined;
    }
    return parts.join(' | ');
  }
  const union = Array.isArray(record.anyOf) ? record.anyOf : Array.isArray(record.oneOf) ? record.oneOf : undefined;
  if (union && union.length > 0) {
    const parts: string[] = [];
    for (const branch of union) {
      const formatted = formatTypeBoxType(branch);
      if (!formatted) return undefined;
      parts.push(formatted);
    }
    return parts.join(' | ');
  }
  if (record.type === 'string') return 'string';
  if (record.type === 'number' || record.type === 'integer') return 'number';
  if (record.type === 'boolean') return 'boolean';
  if (record.type === 'null') return 'null';
  if (record.type === 'array') {
    const itemType = formatTypeBoxType(record.items);
    if (!itemType) return undefined;
    return itemType.includes(' | ') ? `(${itemType})[]` : `${itemType}[]`;
  }
  if (record.type === 'object') {
    const members = formatTypeBoxObjectMembers(record);
    if (members === undefined) return undefined;
    return members.length === 0 ? '{}' : `{ ${members} }`;
  }
  return undefined;
}

/** Derives canonical TypeScript property declarations from a supported TypeBox object schema. */
export function formatTypeBoxObjectMembers(schema: unknown): string | undefined {
  const info = inspectObjectSchema(schema);
  if (!info) return undefined;
  const parts: string[] = [];
  for (const [key, propSchema] of Object.entries(info.properties)) {
    const propType = formatTypeBoxType(propSchema);
    if (!propType) return undefined;
    const optional = info.required.has(key) ? '' : '?';
    parts.push(`${key}${optional}: ${propType}`);
  }
  return parts.join('; ');
}

export function filesDeclarations(names: readonly string[], schemas?: ReadonlyMap<string, unknown>) {
  const body = names
    .map((name) => {
      const spec = memberSpecs.get(name);
      const derived = schemas?.has(name) ? formatTypeBoxObjectMembers(schemas.get(name)) : undefined;
      const input = derived ?? spec?.input ?? '';
      const signature = `  ${name}(input: { ${input} }): Promise<FilesToolResult<${spec?.details ?? 'never'}>>;`;
      return spec?.doc ? `  /** ${spec.doc} */\n${signature}` : signature;
    })
    .join('\n');
  return `declare const files: {\n${body}\n};\ninterface FilesToolResult<Details> {
  content: { type: string; text?: string }[];
  details?: Details;
}
interface FilesTruncation {
  content: string; truncated: boolean; truncatedBy: 'lines' | 'bytes' | null;
  totalLines: number; totalBytes: number; outputLines: number; outputBytes: number;
  lastLinePartial: boolean; firstLineExceedsLimit: boolean; maxLines: number; maxBytes: number;
}`;
}

// Never retain contributed schemas or active member lists.
export function createWorkspaceEngine() {
  return Object.freeze({
    filesDeclarations,
    hasMember: (name: string) => memberSpecs.has(name),
    inputSignature: (name: string, schema: unknown) =>
      formatTypeBoxObjectMembers(schema) ?? memberSpecs.get(name)?.input ?? '',
  });
}
export const WorkspaceEngine = defineServiceContract<ReturnType<typeof createWorkspaceEngine>>()(
  'po/codemode-descriptors',
  {
    scope: 'workspace',
    description: 'Format static code-mode file member descriptions and TypeScript signatures.',
  },
);
export const makeWorkspaceEngine = Effect.sync(createWorkspaceEngine);
