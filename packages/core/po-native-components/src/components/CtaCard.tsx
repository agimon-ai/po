import { Image, type ImageSourcePropType, type StyleProp, Text, View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { Button } from './Button';
import { Panel } from './Panel';

export interface CtaCardProps {
  title: string;
  description: string;
  /** The one action's label. */
  action: string;
  onAction: () => void;
  /** Decorative art beside the heading, such as Po doing the card's job. */
  artwork?: ImageSourcePropType;
  loading?: boolean;
  /** A quiet way to decline, shown under the action when both are set. */
  dismissLabel?: string;
  onDismiss?: () => void;
  /** The outcome of the last action, announced politely. */
  notice?: string;
  style?: StyleProp<ViewStyle>;
}

/** A card asking the person to do one thing: heading, a line of why, one primary action, optional art. */
export function CtaCard({
  title,
  description,
  action,
  onAction,
  artwork,
  loading = false,
  dismissLabel,
  onDismiss,
  notice,
  style,
}: CtaCardProps) {
  return (
    <Panel style={[styles.card, style]}>
      <View style={styles.top}>
        <View style={styles.copy}>
          <Text accessibilityRole="header" style={styles.title}>
            {title}
          </Text>
          <Text style={styles.description}>{description}</Text>
        </View>
        {artwork ? <Image source={artwork} resizeMode="contain" accessible={false} style={styles.artwork} /> : null}
      </View>
      {notice ? (
        <Text accessibilityLiveRegion="polite" style={styles.description}>
          {notice}
        </Text>
      ) : null}
      <Button variant="primary" size="lg" loading={loading} onPress={onAction}>
        {action}
      </Button>
      {onDismiss && dismissLabel ? (
        <Button variant="ghost" size="lg" onPress={onDismiss}>
          {dismissLabel}
        </Button>
      ) : null}
    </Panel>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: { padding: theme.spacing(5), gap: theme.spacing(4) },
  top: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  copy: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  description: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  artwork: { width: theme.spacing(18), height: theme.spacing(18) },
}));
