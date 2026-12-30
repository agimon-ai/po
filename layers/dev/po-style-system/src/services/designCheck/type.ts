/** File operations needed by bounded design checks, supplied by the owning host. */
export interface DesignCheckFileSystem {
  realpath(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<{
    size: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }>;
  readdir(
    filePath: string,
    options: { withFileTypes: true },
  ): Promise<
    {
      name: string;
      isFile(): boolean;
      isDirectory(): boolean;
      isSymbolicLink(): boolean;
    }[]
  >;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  readFile(filePath: string): Promise<Uint8Array>;
}
