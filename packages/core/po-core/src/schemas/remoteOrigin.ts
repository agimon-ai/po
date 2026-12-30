import { defineServiceContract } from './serverScope';

/** Host-owned public routing state, injected independently of browser API context. */
export interface RemoteOrigin {
  current(): string | undefined;
  revision(): number;
}
export const PO_REMOTE_ORIGIN_SERVICE = 'po/remote-origin';
export const PO_REMOTE_ORIGIN_CONTRACT = defineServiceContract<RemoteOrigin>()(PO_REMOTE_ORIGIN_SERVICE, {
  scope: 'host',
  description: 'Read the host public routing state for building remote URLs.',
});
