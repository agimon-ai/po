// Keep the sign-in engine lazy in both Worker deployments.
export type { createIdentityHome, IdentityEnvironment } from '@agimon-ai/po-auth-server';
export { identityWebResponse, IDENTITY_WEB_ROUTES } from '@agimon-ai/po-auth-server';
export const loadIdentity = () => import('@agimon-ai/po-auth-server');
export default loadIdentity;
