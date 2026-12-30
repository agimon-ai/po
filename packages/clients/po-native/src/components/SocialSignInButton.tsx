import { t } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';

export type SocialSignInProvider = 'Google' | 'Microsoft' | 'GitHub';

/** Labelled fallback: po-native does not install react-native-svg. Never substitute unofficial brand marks. */
export function SocialSignInButton({
  provider,
  disabled,
  onPress,
}: {
  provider: SocialSignInProvider;
  disabled?: boolean;
  onPress: () => void;
}) {
  const label = t('native.signIn.continueWith', 'Continue with {provider}', { provider });
  return (
    <Button
      size="lg"
      variant="outline"
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{ minHeight: 44 }}
    >
      {label}
    </Button>
  );
}
