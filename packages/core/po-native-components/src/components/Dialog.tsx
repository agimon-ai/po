import { useT } from '@agimon-ai/po-core/native';
import { withAlpha } from '@agimon-ai/po-theme';
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Platform,
  Pressable,
  type StyleProp,
  Text,
  type TextProps,
  View,
  type ViewProps,
  type ViewStyle,
} from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { CloseIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { useControllable } from '../lib/useControllable';
import { wrapText } from '../lib/wrapText';
import { Button, type ButtonProps } from './Button';

/*
 * The web Dialog as a centred card in an RN Modal: the native shape for a
 * question that blocks, such as a destructive confirmation. Android back and
 * a backdrop tap close it, as Escape and an outside click do on the web.
 */

/** `bg-po-deep/70`. */
const BACKDROP_ALPHA_PERCENT = 70;
/** `animate-po-pop` starts the card slightly small and grows it into place. */
const POP_FROM_SCALE = 0.96;
/** `max-w-[calc(100vw-24px)]`: 12pt clear of each screen edge. */
const SCREEN_MARGIN = 12;

export type DialogWidth = 'sm' | 'md' | 'lg';

interface DialogState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

const DialogContext = createContext<DialogState>({ open: false, setOpen: () => undefined });

export interface DialogProps {
  /** Controlled mode; pair with onOpenChange. Omit it and the dialog keeps its own state. */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}

export function Dialog({ open, defaultOpen = false, onOpenChange, children }: DialogProps) {
  const [current, setOpen] = useControllable(open, defaultOpen, onOpenChange);
  const value = useMemo(() => ({ open: current, setOpen }), [current, setOpen]);
  return <DialogContext.Provider value={value}>{children}</DialogContext.Provider>;
}

/** A Button that opens the enclosing dialog. */
export function DialogTrigger({ onPress, ...props }: ButtonProps) {
  const { setOpen } = useContext(DialogContext);
  return (
    <Button
      onPress={(event) => {
        onPress?.(event);
        setOpen(true);
      }}
      {...props}
    />
  );
}

/** A Button that closes the enclosing dialog. */
export function DialogClose({ onPress, ...props }: ButtonProps) {
  const { setOpen } = useContext(DialogContext);
  return (
    <Button
      onPress={(event) => {
        onPress?.(event);
        setOpen(false);
      }}
      {...props}
    />
  );
}

export interface DialogContentProps {
  /** Width preset; `style` may still override. */
  width?: DialogWidth;
  /** Applied to the card, after the preset. */
  style?: StyleProp<ViewStyle>;
  /** What the backdrop announces as its close action. */
  closeLabel?: string;
  children?: ReactNode;
}

export function DialogContent({ width = 'md', style, closeLabel: closeLabelProp, children }: DialogContentProps) {
  const t = useT();
  const closeLabel = closeLabelProp ?? t('nativeComponents.dialog.close', 'close');
  const { open, setOpen } = useContext(DialogContext);
  const { theme } = useUnistyles();
  const progress = useRef(new Animated.Value(0)).current;
  const [x1, y1, x2, y2] = theme.motion.easing;
  useEffect(() => {
    if (!open) return;
    progress.setValue(0);
    Animated.timing(progress, {
      toValue: 1,
      duration: theme.motion.pop,
      easing: Easing.bezier(x1, y1, x2, y2),
      useNativeDriver: Platform.OS !== 'web',
    }).start();
  }, [open, progress, theme.motion.pop, x1, y1, x2, y2]);
  styles.useVariants({ width });
  return (
    <Modal visible={open} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setOpen(false)}>
      <View style={styles.root}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={closeLabel}
          onPress={() => setOpen(false)}
          // Alpha mixes are computed in render from useUnistyles(), not in StyleSheet.create: on web Unistyles hands
          // the stylesheet CSS variables, which withAlpha cannot read.
          style={[styles.backdrop, { backgroundColor: withAlpha(theme.colors.deep, BACKDROP_ALPHA_PERCENT) }]}
        />
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.card,
            style,
            {
              opacity: progress,
              transform: [{ scale: progress.interpolate({ inputRange: [0, 1], outputRange: [POP_FROM_SCALE, 1] }) }],
            },
          ]}
        >
          {children}
        </Animated.View>
      </View>
    </Modal>
  );
}

export interface DialogPartProps extends Omit<ViewProps, 'children' | 'style'> {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

export interface DialogHeaderProps extends DialogPartProps {
  /**
   * Show the close control at the right of the strip. Off by default, as on
   * the web: Android back and a backdrop tap already close every dialog.
   */
  dismissible?: boolean;
  /** What the close control announces. */
  closeLabel?: string;
}

export function DialogHeader({
  dismissible = false,
  closeLabel: closeLabelProp,
  style,
  children,
  ...props
}: DialogHeaderProps) {
  const t = useT();
  const closeLabel = closeLabelProp ?? t('nativeComponents.dialog.close', 'close');
  const { setOpen } = useContext(DialogContext);
  return (
    <View style={[styles.header, style]} {...props}>
      {children}
      {dismissible ? (
        <Button variant="ghost" size="icon" accessibilityLabel={closeLabel} onPress={() => setOpen(false)}>
          <CloseIcon size={12} color="faint" />
        </Button>
      ) : null}
    </View>
  );
}

export function DialogTitle({ style, ...props }: TextProps) {
  return <Text accessibilityRole="header" style={[styles.title, style]} {...props} />;
}

export function DialogDescription({ style, ...props }: TextProps) {
  return <Text style={[styles.description, style]} {...props} />;
}

export function DialogBody({ style, children, ...props }: DialogPartProps) {
  return (
    <View style={[styles.body, style]} {...props}>
      {wrapText(children, styles.description)}
    </View>
  );
}

export type DialogFooterVariant = 'plain' | 'bar';

export interface DialogFooterProps extends DialogPartProps {
  /** `plain`: buttons alone, inside the body's padding. `bar`: the recessed full-width strip with a hint at the left. */
  variant?: DialogFooterVariant;
}

export function DialogFooter({ variant = 'plain', style, children, ...props }: DialogFooterProps) {
  styles.useVariants({ footer: variant });
  return (
    <View style={[styles.footer, style]} {...props}>
      {wrapText(children, styles.hint)}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: SCREEN_MARGIN },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  card: {
    width: '100%',
    maxHeight: '100%',
    overflow: 'hidden',
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    variants: {
      width: {
        sm: { maxWidth: 360 },
        md: { maxWidth: 480 },
        lg: { maxWidth: 620 },
      },
    },
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    minWidth: 0,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    padding: theme.spacing(3),
  },
  title: {
    flexShrink: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    letterSpacing: theme.letterSpacing.xl,
    fontWeight: theme.fontWeight.semibold,
  },
  description: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  body: { gap: theme.spacing(3), padding: theme.spacing(3) },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    variants: {
      footer: {
        plain: { justifyContent: 'flex-end' },
        bar: {
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          minHeight: 34,
          borderTopWidth: 1,
          borderTopColor: theme.colors['border-soft'],
          backgroundColor: theme.colors.deep,
          paddingHorizontal: theme.spacing(3),
          paddingVertical: theme.spacing(1.5),
        },
      },
    },
  },
  hint: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    lineHeight: theme.lineHeight['2xs'],
  },
}));
