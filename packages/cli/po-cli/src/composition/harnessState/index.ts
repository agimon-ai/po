import {
  HARNESS_STATE_KEYS,
  projectHarnessEnvironment,
  readHarnessState as readSharedHarnessState,
} from '@agimon-ai/po-config/harnessState';
import {
  HARNESS_STATE_POINTER,
  requireHarnessPaths,
  requireHarnessRoot,
  resetHarnessStore,
} from '@agimon-ai/po-config/harnessStore';
import type { HarnessState } from '@agimon-ai/po-config/types';

import { cliHost } from '../../bin/hostBootstrap';
import { HARNESS_EVENT, type HarnessFailureReporter } from '../../composition/runtimeLogSinkTelemetry';

export type { HarnessStateTransactionSnapshot } from '@agimon-ai/po-config/harnessStore';
export type { PoHarnessContext, HarnessState } from '@agimon-ai/po-config/types';
export {
  HARNESS_STATE_KEYS,
  HARNESS_STATE_POINTER,
  projectHarnessEnvironment,
  requireHarnessPaths,
  requireHarnessRoot,
  resetHarnessStore,
};

function telemetryReporter(report?: HarnessFailureReporter): ((key: string, error: unknown) => void) | undefined {
  if (!report) return undefined;
  return (key, error) => {
    report.warn(HARNESS_EVENT.harnessStateParseFailed, error, { 'harness.state.key': key });
  };
}

export function readHarnessState(
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
  report?: HarnessFailureReporter,
): HarnessState {
  return readSharedHarnessState(environment, telemetryReporter(report), cliHost.path);
}
