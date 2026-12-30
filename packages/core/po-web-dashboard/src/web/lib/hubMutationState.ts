interface HubMutationState {
  hostAuthOwnerEpochs?: Readonly<Record<string, number>>;
  updateRequired: boolean;
  updateRequiredHosts?: Readonly<Record<string, boolean>>;
  byId: Readonly<Record<string, { canInteract?: boolean }>>;
  interactions?: Readonly<Record<string, boolean>>;
}

let readState: (() => HubMutationState) | undefined;

/** Read through to the live owner and permissions on every mutation check. */
export function bindHubMutationState(read: () => HubMutationState): void {
  readState = read;
}

export function hubMutationState(): HubMutationState {
  if (!readState) throw new Error('Hub mutation state is not bound.');
  return readState();
}
