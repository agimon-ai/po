import type { Path } from 'effect';

import { browserOutputDirectory } from '../utils/ownerContext.js';

export interface RunSpecAttachment {
  name: string;
  contentType: string;
  path: string;
}

export interface RunSpecAttachmentOptions {
  body?: Uint8Array | string;
  path?: string;
  contentType?: string;
}

export interface RunSpecTestInfo {
  readonly title: string;
  readonly attachments: readonly RunSpecAttachment[];
  attach(name: string, options: RunSpecAttachmentOptions): Promise<void>;
}

export interface TestInfoFs {
  copyFile(source: string, destination: string): Promise<void>;
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
}

export interface RunSpecTestInfoAdapter {
  testInfo: RunSpecTestInfo;
  getAttachments(): RunSpecAttachment[];
}

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  'application/json': '.json',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'text/html': '.html',
  'text/plain': '.txt',
};

function sanitizePathSegment(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized || 'attachment';
}

function attachmentExtension(
  name: string,
  options: RunSpecAttachmentOptions,
  paths: Pick<Path.Path, 'extname'>,
): string {
  const nameExtension = paths.extname(name);
  if (nameExtension) {
    return nameExtension;
  }

  if (options.path) {
    const pathExtension = paths.extname(options.path);
    if (pathExtension) {
      return pathExtension;
    }
  }

  return CONTENT_TYPE_EXTENSIONS[options.contentType ?? ''] ?? '.bin';
}

function validateAttachment(name: string, options: RunSpecAttachmentOptions): void {
  if (!name.trim()) {
    throw new Error('RUN_SPEC_INVALID_ATTACHMENT: attachment name must not be empty');
  }

  const hasBody = options.body !== undefined;
  const hasPath = options.path !== undefined;
  if (hasBody === hasPath) {
    throw new Error('RUN_SPEC_INVALID_ATTACHMENT: provide exactly one of body or path');
  }
}

export function createRunSpecTestInfo(
  sessionId: string,
  title: string,
  paths: Pick<Path.Path, 'extname' | 'join'>,
  fs: TestInfoFs,
): RunSpecTestInfoAdapter {
  const attachments: RunSpecAttachment[] = [];
  const supported: RunSpecTestInfo = {
    title,
    get attachments() {
      return [...attachments];
    },
    async attach(name, options) {
      validateAttachment(name, options);
      const outputDirectory = paths.join(
        await browserOutputDirectory(paths),
        'browse-tool-attachments',
        sanitizePathSegment(sessionId),
        sanitizePathSegment(title),
      );
      await fs.mkdir(outputDirectory, { recursive: true, mode: 0o700 });

      const extension = attachmentExtension(name, options, paths);
      const rawBaseName = paths.extname(name) ? name.slice(0, -paths.extname(name).length) : name;
      const outputPath = paths.join(
        outputDirectory,
        `${String(attachments.length + 1).padStart(3, '0')}-${sanitizePathSegment(rawBaseName)}${extension}`,
      );

      if (options.path) {
        await fs.copyFile(options.path, outputPath);
      } else {
        await fs.writeFile(outputPath, options.body as Uint8Array | string);
      }

      attachments.push({
        name,
        contentType: options.contentType ?? 'application/octet-stream',
        path: outputPath,
      });
    },
  };

  const testInfo = new Proxy(supported, {
    get(target, property, receiver) {
      if (typeof property === 'symbol' || property in target) {
        return Reflect.get(target, property, receiver);
      }

      throw new Error(
        `RUN_SPEC_UNSUPPORTED_TEST_INFO_CAPABILITY: testInfo.${String(property)} is not supported by browse-tool run_spec`,
      );
    },
  });

  return {
    testInfo,
    getAttachments: () => [...attachments],
  };
}
