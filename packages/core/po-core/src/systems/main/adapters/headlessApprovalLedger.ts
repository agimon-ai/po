import type { GrantKey } from '../../../services/grantLedger/type';

interface HookGrants<TCheck, TCommit> {
  checkHookGrants?(keys: readonly GrantKey[]): TCheck;
  commitHookGrants?(keys: readonly GrantKey[]): TCommit;
}

/** A ledger over the approval service's stored hook grants; undefined when that service does not keep them. */
export function approvalHookLedger<TCheck, TCommit>(approval: HookGrants<TCheck, TCommit> | undefined) {
  if (approval?.checkHookGrants === undefined || approval.commitHookGrants === undefined) return undefined;
  return {
    mint: () => undefined,
    consume: () => false,
    clear: () => undefined,
    checkAll: (keys: readonly GrantKey[]) => approval.checkHookGrants!(keys),
    commitAll: (keys: readonly GrantKey[]) => approval.commitHookGrants!(keys),
  };
}
