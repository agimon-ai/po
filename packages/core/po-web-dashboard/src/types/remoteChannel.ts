/**
 * The tunnel transport the cockpit itself speaks: the sealed channel, the sealed HTTP gateway and live Web Push.
 * Remote access settings, pairing and devices belong to po-remote. Mirrors po-core's constants.
 */

const REMOTE_API_ROUTE = '/api/remote';
/** Direct endpoint that establishes one scoped end-to-end channel. */
export const REMOTE_CHANNEL_ROUTE = `${REMOTE_API_ROUTE}/channel`;
/** The only authenticated HTTP gateway exposed on the tunnel listener. */
export const REMOTE_HTTP_ROUTE = `${REMOTE_API_ROUTE}/request`;
/** Device-bound, sealed routes for ephemeral live Web Push registration. */
export const REMOTE_PUSH_ROUTE = `${REMOTE_API_ROUTE}/push`;
export const REMOTE_PUSH_KEY_ROUTE = `${REMOTE_PUSH_ROUTE}/key`;

export type RemoteChannelScope = 'session' | 'protocol' | 'http';
