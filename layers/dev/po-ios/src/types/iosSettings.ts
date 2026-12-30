import type { Static } from 'typebox';

import type { iosSettingsMethod } from '../schemas/iosSettingsMethods';
import type { IosPool } from '../services/devicePool/type';

export type IosSettingsStatus = Static<typeof iosSettingsMethod.output>;
/** Published by the elected activation beside the current pool, withdrawn with it. */
export interface IosSettingsRuntime {
  readonly configFile: string;
  readonly applied: NonNullable<IosSettingsStatus['applied']>;
}

export interface IosSettingsDraft {
  teamId: string;
  maxRunning: string;
  maxStored: string;
  model: string;
  runtime: string;
  warmCount: string;
  idleMinutes: string;
  queueSeconds: string;
  availability: Record<string, 'available' | 'excluded'>;
}

export interface IosSettingsNotice {
  text: string;
  tone: 'info' | 'warning' | 'error';
}

export interface IosSettingsViewProps {
  draft: IosSettingsDraft;
  savedDraft?: IosSettingsDraft;
  status?: IosSettingsStatus;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  conflict: boolean;
  notice?: IosSettingsNotice;
  onChange: <K extends keyof IosSettingsDraft>(key: K, value: IosSettingsDraft[K]) => void;
  onSave: () => void;
  onDiscard: () => void;
  onReload: () => void;
}

/** Global backend root accessor, fenced by its injected scope service lifetime. */
export interface IosSettingsRoot {
  resolveIosServices(): { pool: IosPool | undefined; runtime: IosSettingsRuntime | undefined };
}

export interface IosSettingsTransport {
  request: (input: string, init?: RequestInit) => Promise<Response>;
  requestWithStepUp: (input: string, init?: RequestInit) => Promise<Response>;
}
export type IosSettingsInvoker = (call: {
  mount: { scope: 'host' };
  service: string;
  method: string;
  input: unknown;
}) => Promise<unknown>;
