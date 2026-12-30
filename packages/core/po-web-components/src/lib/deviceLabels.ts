type Translate = (key: string, fallback: string, vars?: Record<string, string>) => string;
const english: Translate = (_, fallback, vars) => fallback.replace('{issuer}', vars?.issuer ?? '');

/** These lists describe different authorities, even when they show the same phone. */
export function deviceCategories(issuer?: string, t: Translate = english) {
  return {
    account: {
      title: issuer
        ? t('webComponents.devices.issuer', 'Account trusted devices ({issuer})', { issuer })
        : t('webComponents.devices.account', 'Account trusted devices'),
      impact: t(
        'webComponents.devices.accountImpact',
        'Revoking removes account trust at this issuer only. Host pairings and remote sessions stay active.',
      ),
    },
    names: {
      title: t('webComponents.devices.names', 'Connected devices'),
      impact: t(
        'webComponents.devices.namesImpact',
        'Names are for display and voice routing only. Renaming never changes access.',
      ),
    },
    phones: {
      title: t('webComponents.devices.phones', 'Paired phones'),
      impact: t(
        'webComponents.devices.phonesImpact',
        'Revoking removes this phone’s key and ends every session using it over tunnel or relay. Browsers, other phones and account trust stay unchanged.',
      ),
    },
    sessions: {
      title: t('webComponents.devices.sessions', 'Active remote sessions'),
      impact: t(
        'webComponents.devices.sessionsImpact',
        'Ending a session invalidates only its cookie. Other sessions, phone keys and passkeys stay active.',
      ),
    },
  };
}

/** Never infer a browser or a paired phone from the device name or user agent. */
export function remoteSessionLabel(trustKind?: string, t: Translate = english): string {
  switch (trustKind) {
    case 'device-key':
      return t('webComponents.devices.phoneKey', 'Phone key');
    case 'passkey':
      return t('webComponents.devices.passkey', 'Passkey');
    case 'pairing':
      return t('webComponents.devices.code', 'Pairing code');
    case 'pairing-enrollment':
      return t('webComponents.devices.enrollment', 'Phone enrollment');
    default:
      return t('webComponents.devices.session', 'Remote session');
  }
}
