import type { useT } from '@agimon-ai/po-core/web';

import type {
  VaultDialog,
  VaultEntrySummary,
  VaultProtection,
  VaultSettingsEntry,
} from '../../../../types/vaultSettings';

type Translator = ReturnType<typeof useT>;

export function entryId(entry: VaultEntrySummary): string {
  return `${entry.namespace}/${entry.key}`;
}

export function matchesQuery(entry: VaultEntrySummary, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || entryId(entry).toLowerCase().includes(needle);
}

export function entryDetail(entry: VaultEntrySummary, t: Translator, locale: string = 'en-GB'): string {
  const updated = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
  return t('vault.ui.entryDetail', 'Updated {date} \u00b7 revision {revision}', {
    date: updated.format(new Date(entry.updatedAt)),
    revision: entry.revision,
  });
}

export function savedCount(entries: readonly VaultEntrySummary[], t: Translator): string {
  return t('vault.ui.savedCount', '{count} saved', { count: entries.length });
}

/** What the page says about where the key lives, written for the person, not the code. */
export const protectionCopy = (
  t: Translator,
): Record<VaultProtection | 'loading' | 'unavailable', { badge: string; title: string; detail: string }> => ({
  keyring: {
    badge: t('vault.ui.protected', 'Protected'),
    title: t('vault.ui.keyKeptInYourSystemKeychain', 'Key kept in your system keychain'),
    detail: t(
      'vault.ui.keychainProtectionDetail',
      'Every secret is encrypted in Po’s database. The key that opens them stays in the keychain, never in a file.',
    ),
  },
  file: {
    badge: t('vault.ui.fileKey', 'File key'),
    title: t('vault.ui.keyKeptInAFileNextToYourSecrets', 'Key kept in a file next to your secrets'),
    detail: t(
      'vault.ui.fileProtectionDetail',
      'This computer has no system keychain, so the key lives in vault/key.bin in your Po folder. Anyone who can read that folder can read your secrets.',
    ),
  },
  loading: {
    badge: t('vault.ui.checking', 'Checking'),
    title: t('vault.ui.openingTheVault', 'Opening the vault'),
    detail: t('vault.ui.poIsLoadingTheKeyThatProtectsYourSecrets', 'Po is loading the key that protects your secrets.'),
  },
  closed: {
    badge: t('vault.ui.notOpenedYet', 'Not opened yet'),
    title: t('vault.ui.opensTheFirstTimePoNeedsASecret', 'Opens the first time Po needs a secret'),
    detail: t(
      'vault.ui.closedProtectionDetail',
      'The key that protects your secrets loads when a sign-in or a plugin first asks for one, or when you add a secret here.',
    ),
  },
  account: {
    badge: t('vault.ui.inYourAccount', 'In your account'),
    title: t('vault.ui.secretsKeptInYourPoAccount', 'Secrets kept in your Po account'),
    detail: t(
      'vault.ui.accountProtectionDetail',
      'Every secret is encrypted in your account and opens only inside Po. Every Po signed in to this account can use them.',
    ),
  },
  unavailable: {
    badge: t('vault.ui.unavailable', 'Unavailable'),
    title: t('vault.ui.poCouldNotOpenTheVault', 'Po could not open the vault'),
    detail: t(
      'vault.ui.unavailableProtectionDetail',
      'Saved secrets are untouched. Sign-ins that need them wait until the vault opens again.',
    ),
  },
});

export const vaultNotes = (t: Translator) => ({
  values: t('vault.ui.valuesHidden', 'Values are never shown here. Replace a secret to change it.'),
  add: t('vault.ui.deviceSaveHint', 'Saved encrypted on this computer. You will not be able to read it back here.'),
  addShared: t(
    'vault.ui.accountSaveHint',
    'Saved encrypted in your Po account. You will not be able to read it back here.',
  ),
  value: t('vault.ui.valueHint', 'Text, or JSON for structured values. Up to 64 KiB.'),
  namespace: t('vault.ui.namespaceHint', 'Usually the plugin that uses it, such as agiflow or mcp.github.'),
  remove: t('vault.ui.removeHint', 'The plugin that uses it will ask you to sign in again the next time it needs it.'),
  removeShared: t(
    'vault.ui.removeSharedHint',
    'Every Po signed in to your account loses it. The plugin that uses it will ask you to sign in again.',
  ),
  share: t('vault.ui.shareWithYourAccount', 'Share with your account'),
  shareHint: t('vault.ui.accountShareHint', 'Every Po signed in to your account can use it, including Po Cloud.'),
});

/** The two lists a signed-in computer shows. */
export const sectionCopy = (t: Translator) => ({
  device: {
    title: t('vault.ui.onThisComputer', 'On this computer'),
    empty: t('vault.ui.nothingKeptOnlyOnThisComputer', 'Nothing kept only on this computer.'),
  },
  shared: {
    title: t('vault.ui.sharedWithYourAccount', 'Shared with your account'),
    empty: t('vault.ui.nothingSharedYetShareASecretFromItsMenu', 'Nothing shared yet. Share a secret from its menu.'),
  },
});

/** The confirm step for moving a secret to the other side, in the person's words. */
export function moveCopy(
  entry: VaultSettingsEntry,
  t: Translator,
): {
  menu: string;
  title: string;
  detail: string;
  confirm: string;
  busy: string;
} {
  return entry.shared
    ? {
        menu: t('vault.ui.keepOnThisComputerOnly', 'Keep on this computer only'),
        title: t('vault.ui.keepOnThisComputerOnlyConfirm', 'Keep on this computer only?'),
        detail: t(
          'vault.ui.moveToDeviceHint',
          'Only this computer can use it. Other Po signed in to your account lose it.',
        ),
        confirm: t('vault.ui.keepOnThisComputer', 'Keep on this computer'),
        busy: t('vault.ui.moving', 'Moving…'),
      }
    : {
        menu: t('vault.ui.shareWithYourAccount', 'Share with your account'),
        title: t('vault.ui.shareWithYourAccountConfirm', 'Share with your account?'),
        detail: t(
          'vault.ui.moveToAccountHint',
          'Every Po signed in to your account can use it, including Po Cloud. It leaves this computer’s vault.',
        ),
        confirm: t('vault.ui.shareSecret', 'Share secret'),
        busy: t('vault.ui.sharing', 'Sharing…'),
      };
}

/** Translate only Po-owned validation copy, leaving unknown host details intact. */
export function vaultFailureMessage(message: string, t: Translator): string {
  switch (message) {
    case 'Po could not open the vault. Try again in a moment.':
      return t('vault.error.unavailable', 'Po could not open the vault. Try again in a moment.');
    case 'Sign in to your Po account to share secrets.':
      return t('vault.error.noAccount', 'Sign in to your Po account to share secrets.');
    case 'This host keeps secrets in your account only.':
      return t('vault.error.noDevice', 'This host keeps secrets in your account only.');
    case 'Use lowercase letters, numbers, dots and dashes, starting with a letter.':
      return t('vault.error.namespace', 'Use lowercase letters, numbers, dots and dashes, starting with a letter.');
    case 'Use 1 to 512 characters, with no line breaks.':
      return t('vault.error.key', 'Use 1 to 512 characters, with no line breaks.');
    case 'Enter a value to save.':
      return t('vault.error.empty', 'Enter a value to save.');
    case 'That JSON does not parse. Fix it, or remove the opening bracket to save it as text.':
      return t(
        'vault.error.json',
        'That JSON does not parse. Fix it, or remove the opening bracket to save it as text.',
      );
    case 'Values can be up to 64 KiB.':
      return t('vault.error.tooLarge', 'Values can be up to 64 KiB.');
    case 'A secret with this name already exists. Replace it from its menu instead.':
      return t('vault.error.exists', 'A secret with this name already exists. Replace it from its menu instead.');
    case 'A secret with this name is already on the other side. Remove one of them first.':
      return t(
        'vault.error.existsThere',
        'A secret with this name is already on the other side. Remove one of them first.',
      );
    case 'This secret changed since you opened it. Close and try again to use the newest version.':
      return t(
        'vault.error.changed',
        'This secret changed since you opened it. Close and try again to use the newest version.',
      );
    case 'Po could not read that request.':
      return t('vault.error.body', 'Po could not read that request.');
    case 'The request did not reach Po on your computer.':
      return t('vault.error.unreachable', 'The request did not reach Po on your computer.');
    default: {
      const status = /^Po answered (\d+)\.$/u.exec(message);
      return status ? t('vault.error.status', 'Po answered {status}.', { status: status[1]! }) : message;
    }
  }
}
function origin(entry: Pick<VaultSettingsEntry, 'sourceId' | 'holder' | 'holderId'>, t: Translator, label?: string) {
  const holder = entry.holderId || entry.holder || '';
  const source = entry.sourceId === 'default' ? 'Default' : label || t('vault.ui.selected', 'this environment');
  return t('vault.ui.origin', '{holder} · From {source}', { holder, source });
}
export function rowDetail(entry: VaultSettingsEntry, t: Translator, locale: string, label?: string) {
  const detail = entryDetail(entry, t, locale);
  if (!entry.sourceId) return detail;
  const status = entry.pendingRemoval ? t('vault.ui.scheduled', 'Removal scheduled') : detail;
  return origin(entry, t, label) + ' · ' + status;
}
export function removalHint(entry: VaultSettingsEntry, t: Translator) {
  if (entry.afterReset)
    return t('vault.ui.fallback', 'After removal: {origin}. Provider access is unchanged.', {
      origin: origin(entry.afterReset, t),
    });
  return entry.shared ? vaultNotes(t).removeShared : vaultNotes(t).remove;
}
export function overrideHint(environment: string, t: Translator) {
  return t('vault.ui.overrideHint', 'Saving affects {environment} only. Default stays unchanged.', { environment });
}

export function secretDialogCopy(dialog: VaultDialog, environment: string, accountOnly: boolean, t: Translator) {
  const notes = vaultNotes(t);
  const { kind } = dialog;
  if (dialog.kind === 'add')
    return {
      kind,
      title: t('vault.ui.addSecret', 'Add secret'),
      description: accountOnly ? notes.addShared : notes.add,
      confirm: t('vault.ui.saveSecret', 'Save secret'),
    };
  const { entry } = dialog;
  const name = entryId(entry);
  if (kind === 'move') {
    const { title, detail, confirm } = moveCopy(entry, t);
    return { kind, title, description: name + '. ' + detail, confirm };
  }
  if (kind === 'remove')
    return {
      kind,
      title: t('vault.ui.removeNamed', 'Remove {name}?', { name }),
      description: removalHint(entry, t),
      confirm: t('vault.ui.removeSecret', 'Remove secret'),
    };
  if (entry.inherited)
    return {
      kind: 'override' as const,
      title: t('vault.ui.override', 'Override in {environment}', { environment }),
      description: name + '. ' + overrideHint(environment, t),
      confirm: t('vault.ui.saveHere', 'Save in {environment}', { environment }),
    };
  return {
    kind,
    title: t('vault.ui.replaceNamed', 'Replace {name}', { name }),
    description: entry.shared || accountOnly ? notes.addShared : notes.add,
    confirm: t('vault.ui.replaceValue', 'Replace value'),
  };
}
