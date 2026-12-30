/** Keep the separate readiness notice unstyled for launchers. */
export function serveSummary(
  version: string,
  environment: string,
  home: string,
  local: boolean,
  terminal: { isTTY?: boolean; columns?: number },
  env: Readonly<Record<string, string | undefined>>,
): string {
  const color = terminal.isTTY && env.TERM !== 'dumb' && env.NO_COLOR === undefined && env.FORCE_COLOR !== '0';
  const title = `Po Web ${version}`;
  const fields = [title, environment, local ? 'local' : 'attached remote', `home: ${home}`];
  const narrow = terminal.isTTY && fields.join(' | ').length + 9 > (terminal.columns ?? 80);
  if (color) fields[0] = `\x1b[1m${title}\x1b[0m`;
  return fields.join(narrow ? '\n  ' : ' | ');
}
