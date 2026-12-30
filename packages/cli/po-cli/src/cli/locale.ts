import { formatMessage } from '@agimon-ai/po-core/locale';

import vi from '../../locales/vi.json' with { type: 'json' };
import zhCN from '../../locales/zh-CN.json' with { type: 'json' };
import { cliHost } from '../bin/hostBootstrap';

type Vars = Readonly<Record<string, string | number>>;

const english = (_key: string, fallback: string, vars?: Vars): string => formatMessage(fallback, vars);
let translate = english;

/** CLI copy in the language `loadCliLocale` picked, English until then and whenever no pack covers a key. */
export function cliText(key: string, fallback: string, vars?: Vars): string {
  return translate(key, fallback, vars);
}

/**
 * Pick the CLI language once from the POSIX locale variables (or PO_LANG). The pack comes from
 * Po's runtime packages, where `po sync` installs selected layers; without it the CLI stays English.
 */
export async function loadCliLocale(
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory = cliHost.homeDirectory,
): Promise<void> {
  translate = english;
  translate = await cliHost.drivers.piSettings.loadRuntimeCliLocale(environment, homeDirectory, { vi, 'zh-CN': zhCN });
}
