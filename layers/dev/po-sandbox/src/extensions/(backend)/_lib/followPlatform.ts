import { PO_FS_CONTRACT, PO_SHELL_CONTRACT, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

/** Either withdrawal retires the pair. Neither provider owns the other subscription. */
export function followPlatform(
  scope: PoServerScopeService,
  attach: (fs: typeof PO_FS_CONTRACT.Service, shell: typeof PO_SHELL_CONTRACT.Service) => () => void,
): () => void {
  let fs: typeof PO_FS_CONTRACT.Service | undefined;
  let shell: typeof PO_SHELL_CONTRACT.Service | undefined;
  let release: (() => void) | undefined;
  const refresh = () => {
    const previous = release;
    release = undefined;
    previous?.();
    if (fs && shell) release = attach(fs, shell);
  };
  const stopFiles = scope.follow(PO_FS_CONTRACT, (next) => {
    fs = next;
    refresh();
    return () => {
      fs = undefined;
      refresh();
    };
  });
  try {
    const stopShell = scope.follow(PO_SHELL_CONTRACT, (next) => {
      shell = next;
      refresh();
      return () => {
        shell = undefined;
        refresh();
      };
    });
    return () => {
      try {
        stopShell();
      } finally {
        stopFiles();
      }
    };
  } catch (error) {
    stopFiles();
    throw error;
  }
}
