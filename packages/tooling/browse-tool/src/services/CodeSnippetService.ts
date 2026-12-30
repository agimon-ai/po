import type { Path } from 'effect';
import { Base64 } from 'effect/encoding';

const textEncoder = new TextEncoder();

export interface SavedCodeSnippet {
  name: string;
  description: string;
  snippetPath: string;
}

export interface LoadedCodeSnippet extends SavedCodeSnippet {
  run: (context: { page: unknown; context: unknown; browser: unknown }) => unknown;
}

interface LoadedSnippetModule {
  name?: unknown;
  description?: unknown;
  run?: unknown;
}

export interface CodeSnippetFs {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  readdir(path: string, options: { withFileTypes: true }): Promise<Array<{ name: string; isFile(): boolean }>>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  stat(path: string): Promise<{ isFile(): boolean }>;
  writeFile(path: string, content: string, encoding: 'utf8'): Promise<void>;
}

export interface ICodeSnippetService {
  getDirectory(): string | undefined;
  listSnippets(): Promise<SavedCodeSnippet[]>;
  loadSnippet(snippetPath: string): Promise<LoadedCodeSnippet>;
  saveSnippet(input: { name: string; description: string; code: string }): Promise<SavedCodeSnippet>;
}

function sanitizeSnippetName(name: string): string {
  const sanitized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized || 'snippet';
}

function indentCode(code: string): string {
  return code
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.length > 0 ? `  ${line}` : line))
    .join('\n');
}

function buildSnippetSource(input: { name: string; description: string; code: string }): string {
  return [
    `export const name = ${JSON.stringify(input.name)};`,
    `export const description = ${JSON.stringify(input.description)};`,
    'export const run = async ({ page, context, browser }) => {',
    indentCode(input.code),
    '};',
    '',
  ].join('\n');
}

async function loadSnippetModule(filePath: string, fs: CodeSnippetFs): Promise<LoadedSnippetModule> {
  const source = await fs.readFile(filePath, 'utf8');
  const { transform } = await import('esbuild');
  const { code } = await transform(source, { loader: 'ts', format: 'esm', target: 'node20' });
  const moduleUrl = `data:text/javascript;base64,${Base64.encode(textEncoder.encode(code))}`;
  return (await import(moduleUrl)) as LoadedSnippetModule;
}

export class CodeSnippetService implements ICodeSnippetService {
  constructor(
    private readonly snippetsDir: string | undefined,
    private readonly paths: Pick<Path.Path, 'join' | 'relative' | 'resolve' | 'sep'>,
    private readonly fs: CodeSnippetFs,
  ) {}

  getDirectory(): string | undefined {
    return this.snippetsDir ? this.paths.resolve(this.snippetsDir) : undefined;
  }

  async listSnippets(): Promise<SavedCodeSnippet[]> {
    const directory = this.requireDirectory();
    await this.fs.mkdir(directory, { recursive: true });

    const entries = await this.fs.readdir(directory, { withFileTypes: true });
    const snippets: SavedCodeSnippet[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) {
        continue;
      }

      const snippetPath = entry.name;
      const filePath = this.paths.join(directory, entry.name);
      const loadedModule = await loadSnippetModule(filePath, this.fs);
      const name =
        typeof loadedModule.name === 'string' && loadedModule.name.trim().length > 0
          ? loadedModule.name
          : entry.name.replace(/\.ts$/, '');
      const description = typeof loadedModule.description === 'string' ? loadedModule.description : '';
      snippets.push({ name, description, snippetPath });
    }

    snippets.sort((left, right) => left.name.localeCompare(right.name));
    return snippets;
  }

  async loadSnippet(snippetPath: string): Promise<LoadedCodeSnippet> {
    const resolvedPath = await this.resolveSnippetPath(snippetPath);
    const loadedModule = await loadSnippetModule(resolvedPath.filePath, this.fs);

    if (typeof loadedModule.run !== 'function') {
      throw new Error(`Snippet "${resolvedPath.snippetPath}" must export a "run" function`);
    }

    return {
      name:
        typeof loadedModule.name === 'string' && loadedModule.name.trim().length > 0
          ? loadedModule.name
          : resolvedPath.snippetPath.replace(/\.ts$/, ''),
      description: typeof loadedModule.description === 'string' ? loadedModule.description : '',
      snippetPath: resolvedPath.snippetPath,
      run: loadedModule.run as LoadedCodeSnippet['run'],
    };
  }

  async saveSnippet(input: { name: string; description: string; code: string }): Promise<SavedCodeSnippet> {
    const directory = this.requireDirectory();
    await this.fs.mkdir(directory, { recursive: true });

    const sanitizedName = sanitizeSnippetName(input.name);
    const snippetPath = `${sanitizedName}.ts`;
    const filePath = this.paths.join(directory, snippetPath);

    await this.fs.writeFile(filePath, buildSnippetSource(input), 'utf8');

    return {
      name: input.name,
      description: input.description,
      snippetPath,
    };
  }

  private requireDirectory(): string {
    const directory = this.getDirectory();
    if (!directory) {
      throw new Error('Snippet storage is not configured. Start browse-tool with --snippets-dir.');
    }
    return directory;
  }

  private async resolveSnippetPath(snippetPath: string): Promise<{ filePath: string; snippetPath: string }> {
    const directory = this.requireDirectory();
    const candidate = snippetPath.endsWith('.ts') ? snippetPath : `${snippetPath}.ts`;
    const resolvedPath = this.paths.resolve(directory, candidate);

    if (
      !resolvedPath.startsWith(`${directory}${this.paths.sep}`) &&
      resolvedPath !== this.paths.join(directory, candidate)
    ) {
      throw new Error('Snippet path must stay within the configured snippets directory');
    }

    const fileStats = await this.fs.stat(resolvedPath).catch(() => null);
    if (!fileStats?.isFile()) {
      throw new Error(`Snippet "${snippetPath}" not found`);
    }

    return {
      filePath: resolvedPath,
      snippetPath: this.paths.relative(directory, resolvedPath),
    };
  }
}
