import {
  DEVICE_AUTH_AUTHENTICATE_ROUTE,
  DEVICE_AUTH_CHALLENGE_ROUTE,
  LIVE_ACTIVITY_ROUTE,
  NATIVE_PUSH_ROUTE,
  PASSKEY_AUTH_BEGIN_ROUTE,
  PASSKEY_AUTH_FINISH_ROUTE,
  PASSKEY_REGISTER_BEGIN_ROUTE,
  PASSKEY_REGISTER_FINISH_ROUTE,
  REMOTE_API_ROUTE,
  TRUSTED_DEVICES_ROUTE,
} from '../../constants/remoteContract';

const OWN_DEVICE_ROUTES: ReadonlySet<string> = new Set([
  `${REMOTE_API_ROUTE}/federation/enroll`,
  TRUSTED_DEVICES_ROUTE,
  TRUSTED_DEVICES_ROUTE + '/confirm',
  NATIVE_PUSH_ROUTE,
  LIVE_ACTIVITY_ROUTE,
  DEVICE_AUTH_CHALLENGE_ROUTE,
  DEVICE_AUTH_AUTHENTICATE_ROUTE,
  PASSKEY_AUTH_BEGIN_ROUTE,
  PASSKEY_AUTH_FINISH_ROUTE,
  PASSKEY_REGISTER_BEGIN_ROUTE,
  PASSKEY_REGISTER_FINISH_ROUTE,
]);

/**
 * The remote-access routes a team host leaves open to someone who is not its owner: those that set up and prove the
 * caller's own device, so a teammate can sign in on it. Pairing others, devices, settings and the tunnel stay the owner's.
 */
export function ownDeviceRemoteRoute(method: string, pathname: string): boolean {
  if (pathname === REMOTE_API_ROUTE) return method === 'GET';
  if (pathname === LIVE_ACTIVITY_ROUTE) return method === 'POST' || method === 'DELETE';
  if (pathname === NATIVE_PUSH_ROUTE) return method === 'POST' || method === 'DELETE';
  return method === 'POST' && OWN_DEVICE_ROUTES.has(pathname);
}
