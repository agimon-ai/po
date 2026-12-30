import type {
  ModeActionResponse,
  ModeArguments,
  ModeCatalogService,
  ModeCatalogSnapshot,
  ModeInvokeOptions,
  ModeRecord,
  ModeRegistrationRef,
} from '../../schemas/mode';

/** Read-only facade used by UI and voice surfaces over the injected service. */
export interface ModeCatalogClient {
  getSnapshot(): ModeCatalogSnapshot;
  list(): ModeRecord[];
  subscribe(listener: () => void): () => void;
  invoke(
    mode: ModeRegistrationRef,
    actionId: string,
    argumentsValue?: ModeArguments,
    options?: ModeInvokeOptions,
  ): Promise<ModeActionResponse>;
}

export function createModeCatalogClient(catalog: ModeCatalogService): ModeCatalogClient {
  return {
    getSnapshot: () => catalog.getSnapshot(),
    list: () => catalog.list(),
    subscribe: (listener) => catalog.subscribe(listener),
    invoke: (mode, actionId, argumentsValue = {}, options = {}) =>
      catalog.invoke(
        {
          operationId: `mode:${crypto.randomUUID()}`,
          mode: structuredClone(mode),
          actionId,
          arguments: structuredClone(argumentsValue),
        },
        'po/mode-client',
        options.signal,
      ),
  };
}
