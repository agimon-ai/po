import type { PoHostTerminalService } from '@agimon-ai/po-contract';
import { qrMatrix } from '@agimon-ai/po-web-components/qrMatrix';

export function terminalQr(value: string, columns: number) {
  const rows = qrMatrix(value);
  if (columns < rows.length + 9) return '';
  const lines: string[] = [];
  for (let y = -4; y < rows.length + 4; y += 2) {
    let line = '';
    for (let x = -4; x < rows.length + 4; x++)
      line += rows[y]?.[x] ? (rows[y + 1]?.[x] ? '█' : '▀') : rows[y + 1]?.[x] ? '▄' : ' ';
    lines.push(line);
  }
  return lines.join('\n');
}
export function safe(value: string | undefined) {
  return String(value ?? 'unknown').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
}
export function terminal(
  host: PoHostTerminalService,
  runtime: Pick<typeof process, 'once' | 'off' | 'exit'> & {
    stdin: {
      isTTY?: boolean;
      on(event: 'data', listener: (data: Uint8Array) => void): void;
      off(event: 'data', listener: (data: Uint8Array) => void): void;
      pause(): void;
      resume(): void;
    };
    stdout: { isTTY?: boolean; columns?: number };
    env: Record<string, string | undefined>;
  },
) {
  const { stdin, stdout, env } = runtime;
  const interactive = !!(stdin.isTTY && stdout.isTTY && host.promptLine && host.writeStdout);
  const print = (text: string) => {
    host.writeStdout?.(text + '\n');
  };
  const qr = (value: string) => (interactive ? terminalQr(value, stdout.columns || 0) : '');
  return {
    interactive,
    print,
    qr,
    async ask(text: string, timeout = 60000) {
      if (!interactive || !host.promptLine) return '';
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeout);
      try {
        return (await host.promptLine(text + ' ', abort.signal)).trim().toLowerCase();
      } finally {
        clearTimeout(timer);
      }
    },
    showInvitation(url: string) {
      if (!interactive || env.TERM === 'dumb') throw new Error('Interactive terminal required.');
      const matrix = qr(url);
      host.writeStdout?.('\x1b[?1049h\x1b[2J\x1b[H');
      const hide = () => {
        stdin.off('data', reveal);
        stdin.pause();
        host.writeStdout?.('\x1b[2J\x1b[?1049l');
        runtime.off('SIGINT', interrupt);
        runtime.off('SIGHUP', interrupt);
      };
      const interrupt = () => {
        hide();
        runtime.exit(130);
      };
      const reveal = (data: Uint8Array) => {
        if (new TextDecoder().decode(data).trim().toLowerCase() === 'l') print(safe(url));
      };
      runtime.once('SIGINT', interrupt);
      runtime.once('SIGHUP', interrupt);
      print(matrix || 'Terminal too narrow for QR.');
      print('[L] + Enter to reveal the private link.');
      stdin.on('data', reveal);
      stdin.resume();
      return hide;
    },
  };
}
