import type { PoServerRegistration } from '../../schemas/serverPlugin';
import type { PoServiceBindingMetadata, PoServiceContract } from '../../schemas/serverScope';
import { leasedApi, makeGenerationGate } from '../../server/generationGate';
import { withTimeout } from '../../server/liveImport';
import { canonical, checkProvider, packageScope } from '../../server/serverScopeAccess';
import { fenceHostApi, fenceHostContext } from './fence';
import type { Activation, CreateHostServicesRegistryOptions, Offer } from './index';

export async function activate(
  options: CreateHostServicesRegistryOptions,
  timeoutMs: number,
  packageName: string,
  offer: Offer,
  generationId: number,
  notice: (error: unknown) => void,
  standing: () => boolean,
): Promise<Activation> {
  const metadata: PoServiceBindingMetadata = offer.metadata ?? {
    owner: { kind: 'unknown', packageName: null, origin: 'unknown' },
    contracts: [],
  };
  const opening = Promise.resolve().then(() => options.open(packageName, metadata));
  const site = await withTimeout(opening, timeoutMs, `${packageName} host activation site`).catch((error: unknown) => {
    // A site that opens after the bound is disposed when it arrives; one that fails late has nothing to dispose.
    void opening
      .then(
        (late) => late.dispose(),
        (late: unknown) => {
          if (late !== error) notice(late);
        },
      )
      .catch(notice);
    throw asError(error);
  });
  const controller = new AbortController();
  const gate = makeGenerationGate();
  const revoke = () => {
    gate.revoke();
    controller.abort();
  };
  offer.gate?.revocationSignal.addEventListener('abort', revoke, { once: true });
  const closeAdmission = () => gate.closeAdmission();
  offer.gate?.backgroundSignal.addEventListener('abort', closeAdmission, { once: true });
  const apis: PoServerRegistration[] = [];
  const withdraws: (() => Promise<void>)[] = [];
  let cleanup: (() => void | Promise<void>) | undefined;
  let refused: string | undefined;
  let stopped = false;
  const open = () => !stopped && offer.gate?.open !== false;
  const attempt = async (step: () => unknown): Promise<void> => {
    try {
      await step();
    } catch (error) {
      notice(error);
    }
  };
  // Each step runs even when an earlier one throws, so one bad disposer never leaves the rest bound.
  const stop = async (): Promise<void> => {
    stopped = true;
    const drained = await gate.drain(timeoutMs);
    offer.gate?.revocationSignal.removeEventListener('abort', revoke);
    offer.gate?.backgroundSignal.removeEventListener('abort', closeAdmission);
    if (!drained.drained) notice(new Error(packageName + ' host API drain timed out'));
    for (const api of apis.reverse()) await attempt(() => api.dispose());
    controller.abort();
    const ending = cleanup;
    if (ending !== undefined)
      await attempt(() => withTimeout(Promise.resolve().then(ending), timeoutMs, `${packageName} host cleanup`));
    for (const withdraw of withdraws.reverse()) await attempt(withdraw);
    await attempt(() => site.dispose());
  };
  async function provide<T>(contract: PoServiceContract<T>, value: T) {
    if (!open()) throw new Error('Host activation ended.');
    const tag = canonical(contract);
    checkProvider(tag, metadata);
    const withdraw = await site.provide(tag, value, gate);
    if (!open()) {
      await withdraw();
      throw new Error('Host activation ended.');
    }
    withdraws.push(withdraw);
    return withdraw;
  }
  const start = () => {
    if (!open() || !standing()) throw new Error('Host activation ended.');
    const activationScope = packageScope(
      { ...site.scope, provide },
      metadata,
      open,
      site.version,
      (release) => {
        if (!open()) void attempt(release);
        else withdraws.push(async () => release());
      },
      undefined,
      'activation',
    );
    return offer.contribution.activate({
      scope: activationScope,
      signal: controller.signal,
      host: {
        context: fenceHostContext(site.host.context, open),
        registerApi(api) {
          if (!open()) throw new Error('Host activation ended.');
          const registration = site.host.registerApi(leasedApi(fenceHostApi(api, open), gate));
          if (!open()) registration.dispose();
          else apis.push(registration);
          if (registration.mounted === false) refused ??= api.basePath;
          return registration;
        },
      },
      provide,
    });
  };
  const running = Promise.resolve().then(() =>
    offer.gate ? offer.gate.activate(packageName + ':' + generationId, start) : start(),
  );
  try {
    const result = await withTimeout(running, timeoutMs, `${packageName} host activation`);
    if (typeof result === 'function') cleanup = result;
    if (!standing()) throw new Error('Host activation ended.');
    if (refused !== undefined) throw new Error(`the host did not mount ${refused}`);
  } catch (error) {
    await stop();
    // A timed-out activation may still finish later; its cleanup then runs, and a late failure is reported.
    if (!cleanup)
      void running
        .then(
          (late) => (typeof late === 'function' ? late() : undefined),
          (late) => {
            if (late !== error) notice(late);
          },
        )
        .catch(notice);
    throw asError(error);
  }
  return { stop };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}
