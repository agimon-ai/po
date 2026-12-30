import { type CliHostControlFilesService, path } from '../../bin/hostBootstrap';

type Files = Pick<CliHostControlFilesService, 'lstat' | 'mkdir' | 'writeFile' | 'readFile' | 'rename' | 'unlink'>;
interface Descriptor {
  bootId: string;
  port: number;
  hostControlToken: string;
}

async function checkedPath(fs: Files, directory: string) {
  const dir = await fs.lstat(directory);
  if (!dir.isDirectory() || dir.mode & 0o022) throw new Error('Host control requires a private server directory.');
  const file = path.join(directory, 'host-control.json');
  const stat = await fs.lstat(file).catch((error: Error & { code?: string }) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid || (stat.mode & 0o777) !== 0o600))
    throw new Error('Unsafe host control descriptor.');
  return file;
}
export async function readHostControl(fs: Files, directory: string): Promise<Descriptor> {
  const value = JSON.parse(await fs.readFile(await checkedPath(fs, directory), 'utf8')) as Descriptor;
  if (
    !Number.isInteger(value.port) ||
    value.port < 1 ||
    value.port > 65535 ||
    typeof value.hostControlToken !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.hostControlToken) ||
    !value.bootId
  )
    throw new Error('Invalid host control descriptor.');
  return value;
}
export async function publishHostControl(fs: Files, directory: string, value: Descriptor) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = await checkedPath(fs, directory);
  const temp = file + '.' + value.bootId;
  await fs.writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try {
    await fs.rename(temp, file);
  } catch (error) {
    await fs.unlink(temp);
    throw error;
  }
  return async () => {
    if ((await readHostControl(fs, directory)).bootId === value.bootId) await fs.unlink(file);
  };
}
