import { useT } from '@agimon-ai/po-core/native';
import type { NativeColorToken } from '@agimon-ai/po-theme';
import { createContext, type ReactNode, useCallback, useContext, useMemo } from 'react';
import { type StyleProp, Text, type TextProps, View, type ViewProps, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CloseIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { useControllable } from '../lib/useControllable';
import { wrapText } from '../lib/wrapText';
import { Button, type ButtonProps } from './Button';
import { SheetFrame } from './SheetFrame';

/*
 * The web Sheet as a bottom sheet: the native shape for a detail view or a
 * short form over what the reader was looking at. `side` and `width` are
 * dropped; a phone sheet rises from the bottom edge and takes the width.
 */

interface SheetState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const SheetContext = createContext<SheetState>({ open: false, setOpen: () => undefined });

export interface SheetProps {
  /** Controlled mode; pair with onOpenChange. Omit it and the sheet keeps its own state. */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}

export function Sheet({ open, defaultOpen = false, onOpenChange, children }: SheetProps) {
  const [current, setOpen] = useControllable(open, defaultOpen, onOpenChange);
  const value = useMemo(() => ({ open: current, setOpen }), [current, setOpen]);
  return <SheetContext.Provider value={value}>{children}</SheetContext.Provider>;
}

/** A Button that opens the enclosing sheet. */
export function SheetTrigger({ onPress, ...props }: ButtonProps) {
  const { setOpen } = useContext(SheetContext);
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

/** A Button that closes the enclosing sheet. */
export function SheetClose({ onPress, ...props }: ButtonProps) {
  const { setOpen } = useContext(SheetContext);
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

export interface SheetContentProps {
  children?: ReactNode;
  /** Pinned actions outside the scrolling body. The footer carries the bottom safe area. */
  footer?: ReactNode;
  /** False when an embedded SheetList owns vertical scrolling. */
  scrollable?: boolean;
  /** The sheet holds unsaved work: a prompt arriving in the conversation leaves it open with a note. */
  keep?: boolean;
  /** False prevents swipe-down and backdrop close, routing backdrop tap and Android Back to onCloseAttempt. */
  dismissible?: boolean;
  /** Runs when the person attempts to dismiss via backdrop tap or Android Back while dismissible is false. */
  onCloseAttempt?: () => void;
  /** Runs after the native modal is dismissed, including a caller-initiated close. */
  onDismiss?: () => void;
  /** Fixed heights such as `['58%']`; given, the sheet stops sizing itself to its content. */
  snapPoints?: (string | number)[];
  /** The dimmed overlay that closes the sheet on tap. Off leaves what is behind visible and usable. */
  backdrop?: boolean;
  /** The sheet and footer surface colour. */
  background?: NativeColorToken;
}

/** The sheet surface. Fields inside it switch to the sheet's own input so the keyboard lifts the sheet. */
export function SheetContent({
  children,
  scrollable = true,
  footer,
  keep,
  dismissible,
  onCloseAttempt,
  onDismiss,
  snapPoints,
  backdrop,
  background,
}: SheetContentProps) {
  const { open, setOpen } = useContext(SheetContext);
  const value = useMemo(() => ({ open, setOpen }), [open, setOpen]);
  const close = useCallback(() => setOpen(false), [setOpen]);
  const pinned = useMemo(
    () => (footer === undefined ? undefined : <SheetContext.Provider value={value}>{footer}</SheetContext.Provider>),
    [footer, value],
  );
  return (
    <SheetFrame
      open={open}
      onClose={close}
      scrollable={scrollable}
      keep={keep}
      dismissible={dismissible}
      onCloseAttempt={onCloseAttempt}
      onDismiss={onDismiss}
      snapPoints={snapPoints}
      backdrop={backdrop}
      background={background}
      {...(pinned === undefined ? {} : { footer: pinned })}
    >
      <SheetContext.Provider value={value}>{children}</SheetContext.Provider>
    </SheetFrame>
  );
}

export interface SheetPartProps extends Omit<ViewProps, 'children' | 'style'> {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

export interface SheetHeaderProps extends SheetPartProps {
  /** Show the close control at the right of the strip. On by default: a sheet is dismissed, not answered. */
  dismissible?: boolean;
  /** What the close control announces. */
  closeLabel?: string;
}

export function SheetHeader({
  dismissible = true,
  closeLabel: closeLabelProp,
  style,
  children,
  ...props
}: SheetHeaderProps) {
  const t = useT();
  const closeLabel = closeLabelProp ?? t('nativeComponents.dialog.close', 'close');
  const { setOpen } = useContext(SheetContext);
  return (
    <View style={[styles.header, style]} {...props}>
      {children}
      {dismissible ? (
        <Button
          variant="ghost"
          size="icon"
          accessibilityLabel={closeLabel}
          onPress={() => setOpen(false)}
          style={styles.close}
        >
          <CloseIcon size={12} color="faint" />
        </Button>
      ) : null}
    </View>
  );
}

export function SheetTitle({ style, ...props }: TextProps) {
  // No line cap: a title at a large Dynamic Type size wraps instead of truncating.
  return <Text accessibilityRole="header" style={[styles.title, style]} {...props} />;
}

export function SheetDescription({ style, ...props }: TextProps) {
  return <Text style={[styles.description, style]} {...props} />;
}

/** The scrolling middle; the sheet itself scrolls, so this only spaces its children. */
export function SheetBody({ style, children, ...props }: SheetPartProps) {
  return (
    <View style={[styles.body, style]} {...props}>
      {wrapText(children, styles.description)}
    </View>
  );
}

export function SheetFooter({ style, children, ...props }: SheetPartProps) {
  return (
    <View style={[styles.footer, style]} {...props}>
      {wrapText(children, styles.hint)}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2.5),
    minWidth: 0,
    // minHeight, not height: a title and description at a large Dynamic Type size push the strip taller.
    minHeight: theme.spacing(11),
    paddingVertical: theme.spacing(1.5),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    paddingHorizontal: theme.spacing(4),
  },
  close: { marginLeft: 'auto' },
  title: {
    flexShrink: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  description: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  body: {
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  footer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    minHeight: 34,
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.deep,
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(1.5),
  },
  hint: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    lineHeight: theme.lineHeight['2xs'],
  },
}));
