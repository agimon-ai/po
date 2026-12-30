import type { McpCallToolResult as CallToolResult } from '@agimon-ai/po-contract/mcpTypes';

export interface PoHeadlessSelection {
  readonly preset: string;
  readonly activeLayers: readonly string[];
  /**
   * Layers a person approved for this session beyond its preset; see `PO_EXTENSIONS_STATE`. The host derives
   * it on every selection from the approvals still matching their builds, so callers never set it.
   */
  readonly extraLayers?: readonly string[];
  readonly domains: readonly string[];
  readonly profile?: string;
  /** Feature-owned activation sets, keyed by the contributing capability. */
  readonly state?: Readonly<Record<string, readonly string[]>>;
}

/** The selection `state` key holding approved extension receipts, one `sessionExtensionReceipt` per layer. */
export const PO_EXTENSIONS_STATE = 'extensions';
/** The one package that may write `PO_EXTENSIONS_STATE`, because its namespace asks the person first. */
export const PO_EXTENSIONS_OWNER = '@agimon-ai/po-preset';

/** A layer this session can turn on with a person's approval, and the exact package builds it would activate. */
export type PoSessionExtensionSource =
  | { readonly kind: 'registry' }
  | { readonly kind: 'local'; readonly root: string; readonly buildCurrent: boolean; readonly sourceStamp: string };

export interface PoSessionExtension {
  readonly layer: string;
  /** `contentRevision` null means the build is unmeasured, so it cannot be approved. */
  readonly packages: readonly {
    readonly packageName: string;
    readonly contentRevision: string | null;
    readonly source?: PoSessionExtensionSource;
  }[];
}

/** The pinned form of one approval: a change to any package's build makes a different receipt. */
export function sessionExtensionReceipt(extension: PoSessionExtension): string {
  const packages = [...extension.packages]
    .sort((left, right) => (left.packageName < right.packageName ? -1 : left.packageName > right.packageName ? 1 : 0))
    .map(({ packageName, contentRevision }) => [packageName, contentRevision]);
  return JSON.stringify({ layer: extension.layer, packages });
}

/** Layers whose saved receipt still matches the offered build exactly. A rebuilt or unmeasured package drops out. */
export function approvedExtensionLayers(
  receipts: readonly string[],
  extensions: readonly PoSessionExtension[],
): string[] {
  const current = new Map(
    extensions
      .filter(({ packages }) => packages.every(({ contentRevision }) => contentRevision !== null))
      .map((extension) => [sessionExtensionReceipt(extension), extension.layer]),
  );
  return [...new Set(receipts.flatMap((receipt) => current.get(receipt) ?? []))];
}

/** One package-owned selection transition. Server packages change exactly one axis per operation. */
export type PoHeadlessSelectionChange =
  | { readonly axis: 'preset'; readonly preset: string }
  | { readonly axis: 'domains'; readonly domains: readonly string[] }
  | { readonly axis: 'profile'; readonly profile?: string }
  | {
      readonly axis: 'state';
      readonly key: string;
      readonly values: readonly string[];
    };

/** A selection axis a listener re-applies from its config even when its value did not change. */
export type PoHeadlessRefreshAxis = 'preset' | 'domains' | 'profile';

/** How a selection was applied. `refresh` names axes whose config changed on disk. */
export interface PoHeadlessSelectionApplied {
  readonly startupSignal?: AbortSignal;
  readonly refresh?: readonly PoHeadlessRefreshAxis[];
}

export interface PoHeadlessRegistration {
  dispose(): void;
}

export type PoHeadlessContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface PoHeadlessToolResult {
  content: PoHeadlessContent[];
  /** Public MCP result data. Internal renderer details are not a remote result contract. */
  structuredContent?: Record<string, unknown>;
  /** Component-only MCP metadata, never inferred from internal renderer details. */
  _meta?: CallToolResult['_meta'];
  details?: unknown;
  isError?: boolean;
}

let crcTable: Uint32Array | undefined;

function crc32(bytes: Uint8Array, start: number, end: number): number {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  return prefix.every((byte, index) => bytes[offset + index] === byte);
}

/** Why the model API would reject this image, or undefined when it looks decodable. Only png, jpeg, gif and webp are checked. */
export function invalidImageReason(data: string, mimeType: string): string | undefined {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  } catch {
    return 'the data is not valid base64';
  }
  if (mimeType === 'image/png') {
    if (!startsWith(bytes, PNG_SIGNATURE)) return 'the data is not a PNG';
    const view = new DataView(bytes.buffer);
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = view.getUint32(offset);
      const end = offset + 8 + length;
      if (end + 4 > bytes.length) break;
      if (crc32(bytes, offset + 4, end) !== view.getUint32(end)) return 'a PNG chunk failed its checksum';
      if (startsWith(bytes, [0x49, 0x45, 0x4e, 0x44], offset + 4)) return undefined;
      offset = end + 4;
    }
    return 'the PNG is truncated';
  }
  if (mimeType === 'image/jpeg') return startsWith(bytes, [0xff, 0xd8]) ? undefined : 'the data is not a JPEG';
  if (mimeType === 'image/gif')
    return startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) ? undefined : 'the data is not a GIF';
  if (mimeType === 'image/webp')
    return startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
      ? undefined
      : 'the data is not a WebP';
  return undefined;
}

/** Keeps valid images and swaps an undecodable one for a text note, since one bad image fails the whole turn and every later one. */
export function dropInvalidImages(content: readonly PoHeadlessContent[]): PoHeadlessContent[] {
  return content.map((part) => {
    if (part.type !== 'image') return part;
    const reason = invalidImageReason(part.data, part.mimeType);
    return reason === undefined ? part : { type: 'text', text: `[image omitted: ${reason}]` };
  });
}

/**
 * Narrows a Pi tool result to the headless contract. Pi types `structuredContent` as any JSON
 * value, while MCP only accepts an object, so anything else is dropped rather than forwarded.
 */
export function toPoHeadlessToolResult(result: {
  readonly content: PoHeadlessContent[];
  readonly details?: unknown;
  readonly structuredContent?: unknown;
  readonly _meta?: CallToolResult['_meta'];
  readonly isError?: boolean;
}): PoHeadlessToolResult {
  const { structuredContent } = result;
  return {
    content: result.content,
    details: result.details,
    ...(result._meta === undefined ? {} : { _meta: result._meta }),
    ...(typeof structuredContent === 'object' && structuredContent !== null && !Array.isArray(structuredContent)
      ? { structuredContent: structuredContent as Record<string, unknown> }
      : {}),
    ...(result.isError === undefined ? {} : { isError: result.isError }),
  };
}
