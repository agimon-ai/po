import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { browseSettingsSection } from '../../_lib/browseSettings';
import type { BrowseFieldId } from '../_lib/browsePanel';

/** Radix Select refuses an empty value, so "unset" travels as this and is written as null. */
const DEFAULT_VALUE = '__default';

export interface BrowserSettingsViewProps {
  values: Partial<Record<BrowseFieldId, string>>;
  loading?: boolean;
  saving?: boolean;
  error?: string;
  onChange?: (id: BrowseFieldId, value: string | null) => void;
  onRetry?: () => void;
  /** The saved profiles, drawn as the page's second section. */
  profiles: ReactNode;
}

/** The Browser settings page: which browser Po opens, then the profiles it keeps. The host draws the heading. */
export function BrowserSettingsView({
  values,
  loading,
  saving,
  error,
  onChange,
  onRetry,
  profiles,
}: BrowserSettingsViewProps) {
  const t = useT();
  return (
    <div data-testid="browser-settings" className="flex min-w-0 flex-col gap-10">
      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('browse.ui.engine', 'Engine')}</SettingsSectionTitle>
          <SettingsSectionDescription>
            {t(
              'browse.ui.appliesToEveryWorkspaceChangesApplyToTheNextBrowserPoOpens',
              'Applies to every workspace. Changes apply to the next browser Po opens.',
            )}
          </SettingsSectionDescription>
        </SettingsSectionHeader>
        {error ? (
          <div role="alert" className="flex flex-wrap items-center gap-2">
            <AlertIcon aria-hidden className="size-4 shrink-0 text-po-red" />
            <p className="text-sm text-po-text">{error}</p>
            <Button size="sm" variant="ghost" disabled={loading || saving} onClick={onRetry}>
              {t('browse.ui.tryAgain', 'Try again')}
            </Button>
          </div>
        ) : null}
        <SettingsCard aria-busy={loading || saving || undefined}>
          {browseSettingsSection(t).fields.map((field) => {
            const id = field.id as BrowseFieldId;
            const value = values[id];
            return (
              <SettingsRow
                key={id}
                data-testid={`browser-setting-${id}`}
                changed={value !== undefined}
                className="items-start"
              >
                <SettingsRowText className="gap-1">
                  <SettingsRowTitle className="flex min-h-6 items-center">{field.label}</SettingsRowTitle>
                  {field.detail ? <SettingsRowDescription>{field.detail}</SettingsRowDescription> : null}
                </SettingsRowText>
                <Select
                  value={value ?? DEFAULT_VALUE}
                  // The fallback only applies when CloakBrowser cannot start.
                  disabled={loading || saving || (id === 'fallback' && values.engine !== 'cloak')}
                  onValueChange={(next) => onChange?.(id, next === DEFAULT_VALUE ? null : next)}
                >
                  <SelectTrigger aria-label={field.label} className="w-full text-sm sm:w-64">
                    <SelectValue placeholder={field.placeholder} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_VALUE}>{field.placeholder}</SelectItem>
                    {(field.options ?? []).map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingsRow>
            );
          })}
        </SettingsCard>
        {/* A failed load leaves nothing loading; the error and its retry say so. */}
        {saving || (loading && !error) ? (
          <p role="status" className="text-sm text-po-dim">
            {saving
              ? t('browse.ui.savingOnYourComputerProgress', 'Saving on your computer…')
              : t('browse.ui.loadingBrowserSettingsProgress', 'Loading browser settings…')}
          </p>
        ) : null}
      </SettingsSection>
      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('browse.ui.profiles', 'Profiles')}</SettingsSectionTitle>
          <SettingsSectionDescription>
            {t(
              'browse.ui.eachProfileKeepsItsOwnSignInsCookiesAndFingerprint',
              'Each profile keeps its own sign-ins, cookies and fingerprint.',
            )}
          </SettingsSectionDescription>
        </SettingsSectionHeader>
        {profiles}
      </SettingsSection>
    </div>
  );
}
