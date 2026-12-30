import { defineServiceContract } from './serverScope';

/** The machine's remote-access gateway, as the host-only `/api/remote` API drives it. */
export interface PoRemoteGateway {
  /** Answers a gateway route, such as `/api/remote/enable`, as the computer itself. */
  fetch(request: Request): Promise<Response>;
}
export const PO_REMOTE_GATEWAY_SERVICE = 'po/remote-gateway';
export const PO_REMOTE_GATEWAY_CONTRACT = defineServiceContract<PoRemoteGateway>()(PO_REMOTE_GATEWAY_SERVICE, {
  scope: 'host',
  description: "Drive the machine's remote-access gateway.",
});
