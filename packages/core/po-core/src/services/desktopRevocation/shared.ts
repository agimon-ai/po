import type { DesktopRevocationCoordinator, DesktopRevocationTarget } from '../../schemas/hostMediaRelease';
import type { PoComputerUseHostBinding } from '../../schemas/hubChannel';

export function createDesktopRevocationCoordinator(
  bridge: PoComputerUseHostBinding | undefined,
): DesktopRevocationCoordinator {
  const attempts = new Map<string, Promise<boolean>>();
  let closed = false;
  const ready = () => {
    closed ||= bridge?.revocationFailure === 'desktop_ipc_closed';
    if (closed) throw new Error('desktop_ipc_closed');
    return bridge?.available === true;
  };
  const valid = (target: DesktopRevocationTarget) =>
    !!target.sessionId && !!target.activationAttemptId && target.grantId !== '';
  return {
    async stopGrant(target) {
      if (!valid(target) || !ready() || !bridge?.stopGrant) return false;
      const key = JSON.stringify([target.sessionId, target.activationAttemptId, target.grantId]);
      const current = attempts.get(key);
      if (current) return current;
      const attempt = bridge
        .stopGrant({ ...target })
        .then((ok) => ready() && ok === true)
        .finally(() => attempts.delete(key));
      attempts.set(key, attempt);
      return attempt;
    },
    async verifyRevoked(target) {
      if (!valid(target) || !ready() || !bridge?.verifyRevoked) return false;
      const revoked = await bridge.verifyRevoked({ ...target });
      return ready() && revoked === true;
    },
  };
}
