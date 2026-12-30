import { portableCapabilities, unavailable } from '../designCapabilities';
import { readDesignTarget } from '../designCheck';
import { extractStoryExports } from '../storyPreview/exports';
import { admitDesignPath, createDesignCheckFiles, createCheckOperations, designRecord, designString } from './shared';
import type { DesignOperationsOptions, PortableDesignOperations } from './type';

export { admitDesignPath, createDesignCheckFiles, designRecord, designString };

/** Read only. The session supplies PO_FS_CONTRACT; never use the CLI or preview adapters. */
export function createDesignOperations(options: Omit<DesignOperationsOptions, 'previews'>): PortableDesignOperations {
  const { fs, path, cwd, workspaceRoot, invocation } = options;
  if (!fs) throw new Error('Portable design requires PO_FS_CONTRACT.');
  const root = { fs, path, cwd, workspaceRoot };
  const filesFor = (signal: AbortSignal) => createDesignCheckFiles(fs, signal, 512 * 1024, 17 * 1024 * 1024);
  const checks = (signal: AbortSignal) =>
    createCheckOperations({
      indexes: options.indexes,
      path,
      cwd,
      workspaceRoot,
      invocation,
      files: { ...filesFor(signal), writeFile: async () => unavailable('writeFile') },
    });
  const metadata: PortableDesignOperations['metadata'] = async (input, signal) => {
    const record = designRecord(input, ['storyPath', 'appPath']);
    const story = await admitDesignPath(root, designString(record, 'storyPath')!, 'storyPath', signal);
    if (!/[.]stories[.][jt]sx?$/u.test(story)) throw new Error('Expected a story file.');
    const app = designString(record, 'appPath', true);
    const files = filesFor(signal);
    let project = app === undefined ? workspaceRoot : await admitDesignPath(root, app, 'appPath', signal);
    let resolution: 'explicit' | 'config' | 'package' | 'workspace' = app === undefined ? 'workspace' : 'explicit';
    if (app === undefined) {
      let directory = path.dirname(story);
      for (let depth = 0; ; depth++) {
        if (depth >= 64) throw new Error('Story project depth exceeded.');
        const exists = async (name: string) =>
          files.lstat(path.join(directory, name)).then(
            (info) => info.isFile(),
            () => false,
          );
        if (await exists('style-system.config.yaml')) {
          project = directory;
          resolution = 'config';
          break;
        }
        if (resolution === 'workspace' && (await exists('package.json'))) {
          project = directory;
          resolution = 'package';
        }
        if (directory === workspaceRoot) break;
        directory = path.dirname(directory);
      }
    }
    const source = await files.readFile(story, 'utf8');
    signal.throwIfAborted();
    return {
      storyPath: path.relative(workspaceRoot, story),
      appPath: path.relative(workspaceRoot, project) || '.',
      projectResolution: resolution,
      exports: (options.indexes?.storyExports ?? extractStoryExports)(source),
    };
  };
  return {
    capabilities: portableCapabilities,
    metadata,
    async discover(input, signal) {
      const record = designRecord(input, ['targetPath']);
      const targetPath = await admitDesignPath(root, designString(record, 'targetPath')!, 'targetPath', signal);
      const target = await readDesignTarget(targetPath, filesFor(signal));
      const component = await metadata(
        {
          storyPath: path.resolve(workspaceRoot, target.storyPath),
          appPath: path.resolve(workspaceRoot, target.appPath),
        },
        signal,
      );
      if (!component.exports.some((entry) => entry.exportName === target.storyExport))
        throw new Error('Unknown story export.');
      return { component, storyExport: target.storyExport, tokens: target.managedTokens ?? [] };
    },
    async check(input, signal) {
      if (input.reportPath !== undefined) unavailable('writeFile');
      return checks(signal).check(input, signal);
    },
    verify: (input, signal) => checks(signal).verify(input, signal),
    preview: async () => unavailable('preview'),
  };
}
