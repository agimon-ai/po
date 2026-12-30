import { useT } from '@agimon-ai/po-core/native';
import {
  AlertIcon,
  Button,
  CheckIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  fontOf,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { browseSettingsSection } from '../../_lib/browseSettings';

export interface BrowserSettingsViewProps {
  values: Partial<Record<'engine' | 'fallback', string>>;
  loading?: boolean;
  saving?: boolean;
  error?: string;
  onChange?: (id: 'engine' | 'fallback', value: string | null) => void;
  onRetry?: () => void;
}

/** The host owns the heading and scroll. Each choice opens the shared native action sheet. */
export function BrowserSettingsView({ values, loading, saving, error, onChange, onRetry }: BrowserSettingsViewProps) {
  const t = useT();
  return (
    <View style={styles.page}>
      <Text style={styles.dim}>
        {t(
          'browse.ui.appliesToEveryWorkspaceChangesApplyToTheNextBrowserPoOpens',
          'Applies to every workspace. Changes apply to the next browser Po opens.',
        )}
      </Text>
      {error ? (
        <View accessibilityRole="alert" style={styles.notice}>
          <View style={styles.errorLine}>
            <AlertIcon size={16} color="red" />
            <Text style={styles.error}>{error}</Text>
          </View>
          <Button variant="ghost" disabled={loading || saving} onPress={onRetry}>
            {t('browse.ui.tryAgain', 'Try again')}
          </Button>
        </View>
      ) : loading ? (
        <Text accessibilityLiveRegion="polite" style={styles.dim}>
          {t('browse.ui.loadingBrowserSettings', 'Loading browser settings')}
        </Text>
      ) : null}
      {browseSettingsSection(t).fields.map((field) => {
        const id = field.id as 'engine' | 'fallback';
        const value = values[id];
        const label = field.options?.find((option) => option.value === value)?.label ?? value ?? field.placeholder;
        return (
          <View key={id} style={styles.field}>
            <Text style={styles.label}>{field.label}</Text>
            <DropdownMenu>
              <DropdownMenuTrigger
                variant="outline"
                // The fallback only applies when CloakBrowser cannot start.
                disabled={loading || saving || (id === 'fallback' && values.engine !== 'cloak')}
                style={styles.choice}
                accessibilityLabel={`${field.label}, ${label}`}
              >
                {label}
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                {[{ value: null, label: field.placeholder }, ...(field.options ?? [])].map((option) => (
                  <DropdownMenuItem
                    key={option.value ?? 'default'}
                    disabled={saving}
                    onSelect={() => onChange?.(id, option.value)}
                  >
                    {option.value === (value ?? null) ? <CheckIcon size={16} color="green" /> : null}
                    <Text style={styles.option}>{option.label}</Text>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Text style={styles.dim}>{field.detail}</Text>
          </View>
        );
      })}
      {saving ? (
        <Text accessibilityLiveRegion="polite" style={styles.dim}>
          {t('browse.ui.savingOnYourComputer', 'Saving on your computer')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: { gap: theme.spacing(5) },
  notice: { gap: theme.spacing(2) },
  errorLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  field: { gap: theme.spacing(2) },
  choice: { minHeight: 44, alignSelf: 'stretch' },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  option: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    flexShrink: 1,
    color: theme.colors.text,
  },
}));
