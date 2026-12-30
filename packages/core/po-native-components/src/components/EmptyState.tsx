import { IconColorContext } from '@agimon-ai/po-native-components/shell';
import type { ReactNode } from 'react';
import { type StyleProp, Text, View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { AlertIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { wrapText } from '../lib/wrapText';
import { Button } from './Button';

/** One button an empty state offers: the next step that fills the surface. */
export interface EmptyStateAction {
  label: string;
  onAction: () => void;
  loading?: boolean;
  disabled?: boolean;
  testId?: string;
}

export type EmptyStateSize = 'page' | 'panel' | 'compact' | 'inline';

export interface EmptyStateProps {
  title: ReactNode;
  /** Guidance: why the surface is empty and what fills it. */
  description?: ReactNode;
  /** A glyph from the icon set, drawn in a quiet badge above the title (beside it when compact). Defaults to an alert glyph when `tone` is `error`. */
  icon?: ReactNode;
  /** The one primary step. Filled jade on page and panel, outline when compact. */
  action?: EmptyStateAction;
  /** A quieter second step, such as clearing a filter or retrying. */
  secondaryAction?: EmptyStateAction;
  /**
   * page: a whole screen. panel: a dock or tab (the default).
   * compact: a list row; left-aligned and never takes `flex: 1`.
   * inline: one quiet line under a header that already names the surface, such as an activity card.
   * Drops the icon and frame; `surface` does not apply.
   */
  size?: EmptyStateSize;
  /** `plain` drops the card border when the empty state already sits inside a card. */
  surface?: 'card' | 'plain';
  /** `error` announces the state as an alert and tints only the icon red. */
  tone?: 'neutral' | 'error';
  /** Anything under the actions: a hint, a status line. */
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** The card every empty screen and panel shares: icon, title, guidance and, when the person can act, the next step. */
export function EmptyState({
  title,
  description,
  icon,
  action,
  secondaryAction,
  size = 'panel',
  surface = 'card',
  tone = 'neutral',
  children,
  style,
  testID,
}: EmptyStateProps) {
  // Inline has no variant styles of its own; hooks still run on every render.
  styles.useVariants({ size: size === 'inline' ? 'compact' : size });
  const compact = size === 'compact';
  const error = tone === 'error';
  if (size === 'inline') {
    return (
      <View
        testID={testID}
        accessibilityRole={error ? 'alert' : undefined}
        accessibilityLiveRegion={error ? 'polite' : undefined}
        style={[styles.inline, style]}
      >
        {/* As at every other size, only the icon is red; the words stay readable. */}
        <View style={styles.inlineRow}>
          {error ? <AlertIcon size={14} color="red" /> : null}
          <Text style={styles.inlineText}>
            <Text style={styles.inlineTitle}>{title}</Text>
            {description ? <> · {description}</> : null}
          </Text>
        </View>
        {action || secondaryAction ? (
          <View style={styles.actions}>
            {action ? (
              <Button
                variant="outline"
                size="sm"
                loading={action.loading}
                disabled={action.disabled}
                testID={action.testId}
                onPress={action.onAction}
              >
                {action.label}
              </Button>
            ) : null}
            {secondaryAction ? (
              <Button
                variant="ghost"
                size="sm"
                loading={secondaryAction.loading}
                disabled={secondaryAction.disabled}
                testID={secondaryAction.testId}
                onPress={secondaryAction.onAction}
              >
                {secondaryAction.label}
              </Button>
            ) : null}
          </View>
        ) : null}
        {children}
      </View>
    );
  }
  const glyph = icon ?? (error ? <AlertIcon size={ICON_SIZE[size]} /> : null);
  return (
    <View
      testID={testID}
      accessibilityRole={error ? 'alert' : undefined}
      accessibilityLiveRegion={error ? 'polite' : undefined}
      style={[styles.frame, style]}
    >
      <View style={[styles.card, surface === 'card' && styles.surface]}>
        {glyph ? (
          <View
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            style={[styles.icon, !compact && (error ? styles.iconEdgeError : styles.iconEdge)]}
          >
            <IconColorContext.Provider value={error ? 'red' : 'dim'}>{glyph}</IconColorContext.Provider>
          </View>
        ) : null}
        <View style={styles.content}>
          <View style={styles.copy}>
            <View accessibilityRole="header">{wrapText(title, styles.title)}</View>
            {description ? wrapText(description, styles.description) : null}
          </View>
          {action || secondaryAction ? (
            <View style={styles.actions}>
              {action ? (
                <Button
                  variant={compact ? 'outline' : 'primary'}
                  size={BUTTON_SIZE[size]}
                  loading={action.loading}
                  disabled={action.disabled}
                  testID={action.testId}
                  onPress={action.onAction}
                >
                  {action.label}
                </Button>
              ) : null}
              {secondaryAction ? (
                <Button
                  variant={compact ? 'ghost' : 'outline'}
                  size={BUTTON_SIZE[size]}
                  loading={secondaryAction.loading}
                  disabled={secondaryAction.disabled}
                  testID={secondaryAction.testId}
                  onPress={secondaryAction.onAction}
                >
                  {secondaryAction.label}
                </Button>
              ) : null}
            </View>
          ) : null}
          {children}
        </View>
      </View>
    </View>
  );
}

const BUTTON_SIZE = { page: 'lg', panel: 'md', compact: 'sm' } as const;
const ICON_SIZE = { page: 24, panel: 20, compact: 16 } as const;
const styles = StyleSheet.create((theme) => ({
  inline: { alignSelf: 'stretch', minWidth: 0, alignItems: 'flex-start', gap: theme.spacing(2) },
  inlineText: {
    flexShrink: 1,
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  inlineTitle: { fontWeight: theme.fontWeight.medium },
  inlineRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1), minWidth: 0 },
  frame: {
    minWidth: 0,
    variants: {
      size: {
        page: {
          flex: 1,
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: theme.spacing(3),
          paddingVertical: theme.spacing(6),
        },
        panel: {
          flex: 1,
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: theme.spacing(3),
          paddingVertical: theme.spacing(4),
        },
        compact: { alignSelf: 'stretch' },
      },
    },
  },
  card: {
    width: '100%',
    minWidth: 0,
    variants: {
      size: {
        page: { maxWidth: 520, alignItems: 'center', gap: theme.spacing(3), padding: theme.spacing(6) },
        panel: { maxWidth: 520, alignItems: 'center', gap: theme.spacing(3), padding: theme.spacing(5) },
        compact: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2.5), padding: theme.spacing(3) },
      },
    },
  },
  // A quiet dashed outline with no fill, as on the web.
  surface: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: theme.colors.border,
  },
  icon: {
    alignItems: 'center',
    justifyContent: 'center',
    variants: {
      size: {
        page: { width: 48, height: 48, borderRadius: 24, backgroundColor: theme.colors.deep },
        panel: { width: 40, height: 40, borderRadius: 20, backgroundColor: theme.colors.deep },
        compact: { width: 20, height: theme.lineHeight.base },
      },
    },
  },
  iconEdge: { borderWidth: 1, borderColor: theme.colors['border-soft'] },
  iconEdgeError: { borderWidth: 1, borderColor: theme.colors['edge-red'] },
  content: {
    minWidth: 0,
    variants: {
      size: {
        page: { alignSelf: 'stretch', alignItems: 'center', gap: theme.spacing(4) },
        panel: { alignSelf: 'stretch', alignItems: 'center', gap: theme.spacing(4) },
        compact: { flex: 1, alignItems: 'flex-start', gap: theme.spacing(2) },
      },
    },
  },
  copy: {
    minWidth: 0,
    variants: {
      size: {
        page: { alignItems: 'center', gap: theme.spacing(1.5) },
        panel: { alignItems: 'center', gap: theme.spacing(1.5) },
        compact: { alignSelf: 'stretch', gap: theme.spacing(0.5) },
      },
    },
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
    variants: {
      size: {
        page: { justifyContent: 'center' },
        panel: { justifyContent: 'center' },
        compact: { justifyContent: 'flex-start' },
      },
    },
  },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    variants: {
      size: {
        page: {
          fontSize: theme.fontSize.xl,
          lineHeight: theme.lineHeight.xl,
          letterSpacing: theme.letterSpacing.xl,
          textAlign: 'center',
        },
        panel: { fontSize: theme.fontSize.lg, lineHeight: theme.lineHeight.lg, textAlign: 'center' },
        compact: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
      },
    },
  },
  description: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    variants: {
      size: {
        page: {
          maxWidth: 360,
          fontSize: theme.fontSize.base,
          lineHeight: theme.lineHeightRelaxed.base,
          textAlign: 'center',
        },
        panel: {
          maxWidth: 360,
          fontSize: theme.fontSize.base,
          lineHeight: theme.lineHeightRelaxed.base,
          textAlign: 'center',
        },
        compact: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
      },
    },
  },
}));
