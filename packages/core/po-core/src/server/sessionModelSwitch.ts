import { CODEX_PROVIDER_ID } from '@agimon-ai/po-provider';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';

import type { PoHeadlessModelSettings } from '../schemas/headlessSession';
import type { SessionSwitchValues } from '../schemas/sessionSwitch';
import { CODEX_API } from '../services/modelDispatch';
import type { DirectHarnessRuntime } from '../types/server/directHarnessRuntime';

type ModelChange = Partial<PoHeadlessModelSettings> & { fast?: boolean };

export async function modelCapabilities(
  runtime: DirectHarnessRuntime,
  model: { provider: string; id: string } | string,
) {
  const available = (await runtime.availableModels()).find((item) =>
    typeof model === 'string'
      ? item.provider + '/' + item.id === model
      : item.provider === model.provider && item.id === model.id,
  );
  if (!available) throw new Error('Requested model is unavailable.');
  return {
    thinkingLevels: getSupportedThinkingLevels(available),
    fast: available.api === CODEX_API && available.provider === CODEX_PROVIDER_ID,
  };
}

/** Direct application is only for an already admitted composite change, startup, or a host without switch support. */
export async function switchModelSettings(
  runtime: DirectHarnessRuntime,
  input: ModelChange,
  authority: string,
  validateAuthority: () => void = () => {},
  startup = false,
  requestId?: string,
) {
  const { model, fast } = structuredClone(input);
  let { thinkingLevel } = input;
  const coordinator = runtime.settingsSwitch;
  // Legacy RPCs without request IDs still need admission during apply.
  const nested = !requestId && authority.startsWith('headless.') && coordinator?.isApplying();
  if (!coordinator || startup || nested) {
    if (requestId) throw new Error('Session settings switches unavailable.');
    if (model) await runtime.setModel(model);
    if (thinkingLevel !== undefined) await runtime.setThinkingLevel(thinkingLevel);
    if (fast !== undefined) await runtime.setFastMode(fast);
    return;
  }
  if (!model && thinkingLevel === undefined && fast === undefined) throw new Error('Missing model settings.');
  const initial = await runtime.readAgentSelection();
  const from: SessionSwitchValues = {};
  const to: SessionSwitchValues = {};
  if (model) {
    if (thinkingLevel === undefined) {
      const next = (await runtime.availableModels()).find(
        (item) => item.provider === model.provider && item.id === model.id,
      );
      if (next) {
        const level = clampThinkingLevel(next, initial.thinkingLevel);
        if (level !== initial.thinkingLevel) thinkingLevel = level;
      }
    }
    from.model = initial.model ? [initial.model.provider + '/' + initial.model.id] : [];
    to.model = [model.provider + '/' + model.id];
  }
  if (thinkingLevel !== undefined) {
    from.thinking = [initial.thinkingLevel];
    to.thinking = [thinkingLevel];
  }
  if (fast !== undefined) {
    from.fast = [String((await runtime.readState()).fastMode)];
    to.fast = [String(fast)];
  }
  const snapshot = async () => ({
    ...(await runtime.readAgentSelection()),
    fast: (await runtime.readState()).fastMode === true,
  });
  const rollback = async (value: unknown) => {
    const before = value as Awaited<ReturnType<typeof snapshot>>;
    const current = await snapshot();
    if (
      model &&
      before.model &&
      (current.model?.id !== before.model.id || current.model?.provider !== before.model.provider)
    )
      await runtime.setModel(before.model);
    if (current.thinkingLevel !== before.thinkingLevel) await runtime.setThinkingLevel(before.thinkingLevel);
    if (current.fast !== before.fast) await runtime.setFastMode(before.fast);
  };
  const { id, status, disposition, winners } = await coordinator.request({
    from,
    to,
    authority,
    ...(requestId ? { requestId } : {}),
    async validate(target = to, signal) {
      validateAuthority();
      signal?.throwIfAborted();
      const key = target.model?.[0];
      const selected = key ?? (await runtime.readAgentSelection()).model;
      if (!selected) {
        if (!key && target.fast?.[0] === 'false' && !target.thinking) return;
        throw new Error('Requested model is unavailable.');
      }
      const capabilities = await modelCapabilities(runtime, selected);
      if (target.fast?.[0] === 'true' && !capabilities.fast)
        throw new Error('Fast mode requires an OpenAI Codex model');
      const level = target.thinking?.[0];
      if (level !== undefined && !capabilities.thinkingLevels.some((value) => value === level))
        throw new Error('Unsupported thinking level.');
    },
    snapshot,
    rollback,
    async apply(signal, target = to) {
      signal?.throwIfAborted();
      if (model && target.model?.[0] === to.model?.[0]) await runtime.setModel(model);
      signal?.throwIfAborted();
      if (thinkingLevel !== undefined && target.thinking?.[0] === thinkingLevel)
        await runtime.setThinkingLevel(thinkingLevel);
      signal?.throwIfAborted();
      if (fast !== undefined && target.fast?.[0] === String(fast)) await runtime.setFastMode(fast);
    },
  });
  return { id, status, disposition, winners };
}
