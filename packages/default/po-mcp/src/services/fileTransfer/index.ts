import type { PoGuardedFiles, PoHostNetworkService } from '@agimon-ai/po-contract';
import type { PoHeadlessHostService, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { PoAttachmentFiles } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
import { Value } from 'typebox/value';

import { SaveFileParameters, ShareFileParameters } from '../../schemas/fileTransfer';
import type { McpRunner } from '../mcpRunner';

/** What the transfer tools borrow from the session that owns them. */
export interface FileTransferOwner {
  /** Aborts when the owning root closes. */
  readonly signal?: AbortSignal;
  readonly host?: { readonly context: Pick<PoApiContext, 'shareFile' | 'homeDirectory'> };
  readonly network?: () => PoHostNetworkService | undefined;
  readonly path?: Path.Path;
  readonly agent?: Pick<PoHeadlessHostService, 'context'>;
  /** The host's private upload storage, read per save; without it attachments are refused. */
  readonly attachmentFiles?: () => PoAttachmentFiles | undefined;
  /** The host's guarded file capability, read per cwd save; without it cwd writes are refused. */
  readonly guardedFiles?: () => PoGuardedFiles | undefined;
  readonly invocation?: McpRunner;
}

export function createFileTransferTools(owner?: FileTransferOwner): PoHeadlessTool[] {
  return [
    {
      // web-plugin-tool-renderers: ignore share_file, remote-only file transfer
      name: 'share_file',
      effect: 'write',
      description: 'Publish a session file as a short-lived public download link. No consent prompt.',
      parameters: ShareFileParameters,
      _meta: { 'po/fileTransfer': true },
      async execute(_id, input, signal) {
        const executionSignal = AbortSignal.any([
          ...(signal ? [signal] : []),
          ...(owner?.signal ? [owner.signal] : []),
        ]);
        executionSignal.throwIfAborted();
        if (!Value.Check(ShareFileParameters, input)) throw new Error('Invalid share_file parameters.');
        const host = owner?.host?.context;
        if (!host?.shareFile) throw new Error('File sharing is unavailable.');
        const shared = await host.shareFile(input.path, 'share_file');
        if (executionSignal.aborted) {
          shared.revoke();
          executionSignal.throwIfAborted();
        }
        const result = {
          url: shared.url,
          fileName: shared.fileName,
          mimeType: shared.mimeType,
          size: shared.size,
          expiresAt: shared.expiresAt,
          maxDownloads: shared.maxDownloads,
        };
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } };
      },
    },
    {
      // web-plugin-tool-renderers: ignore save_file, remote-only file transfer
      name: 'save_file',
      effect: 'write',
      description:
        'Save a public HTTPS file (25 MiB maximum) or base64 file (5 MiB maximum) to session attachments or a new relative cwd path.',
      parameters: SaveFileParameters,
      _meta: { 'po/fileTransfer': true, 'openai/fileParams': ['file'] },
      async execute(_id, input, cancellation) {
        if (!Value.Check(SaveFileParameters, input)) throw new Error('Provide exactly one file form.');
        const context = owner?.agent?.context;
        const path = owner?.path;
        if (!context || !path) throw new Error('Session file storage is unavailable.');
        const signal = AbortSignal.any([
          ...(cancellation ? [cancellation] : []),
          ...(owner?.signal ? [owner.signal] : []),
        ]);
        signal.throwIfAborted();
        const { downloadPublicFile, decodeFileBase64 } = await import('../nodeHost/download');
        signal.throwIfAborted();
        const file = input.file;
        const bytes =
          'download_url' in file
            ? await downloadPublicFile(owner.network?.(), file.download_url, signal, owner.invocation)
            : decodeFileBase64(file.data_base64);
        signal.throwIfAborted();
        const name = 'download_url' in file ? file.file_name : file.name;
        let result;
        if (input.path === undefined) {
          const { writeSessionAttachment } = await import('@agimon-ai/po-session/attachments');
          signal.throwIfAborted();
          const homeDirectory = owner?.host?.context.homeDirectory ?? context.configHomeDirectory;
          if (!homeDirectory) throw new Error('Session file storage is unavailable.');
          result = await writeSessionAttachment(
            context.sessionId,
            name,
            bytes,
            { environment: context.environment, homeDirectory, path },
            owner?.attachmentFiles?.(),
          );
        } else {
          const { writeCwdFile } = await import('../nodeHost/storage');
          signal.throwIfAborted();
          result = {
            path: await writeCwdFile(path, context.cwd, input.path, bytes, owner?.guardedFiles?.()),
            name: path.basename(input.path),
            size: bytes.length,
            mimeType: 'application/octet-stream',
          };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } };
      },
    },
  ];
}
