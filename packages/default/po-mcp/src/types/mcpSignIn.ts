import type { McpSignInGrant } from './webMcp';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

/** Only provider evidence identifies an account. The vault holder identifies storage. */
export function providerAccount(grant: McpSignInGrant, t: Translate) {
  const identity = grant.verifiedIdentity;
  return identity?.issuer && identity.subject
    ? t('mcp.account.verified', '{subject} ({issuer})', { subject: identity.subject, issuer: identity.issuer })
    : t('mcp.account.unverified', 'Account not verified');
}

export function signInDetails(target: { environmentId: string; grant?: McpSignInGrant }, t: Translate) {
  const details = [{ label: t('mcp.account.environment', 'Environment'), value: target.environmentId }];
  const grant = target.grant;
  if (grant) {
    details.push(
      { label: t('mcp.account.provider', 'Provider account'), value: providerAccount(grant, t) },
      { label: t('mcp.account.source', 'Saved in'), value: grant.environmentId },
      {
        label:
          grant.holder === 'device'
            ? t('mcp.account.device', 'Vault device')
            : t('mcp.account.holder', 'Vault account'),
        value: grant.holderId,
      },
    );
  }
  return details;
}
