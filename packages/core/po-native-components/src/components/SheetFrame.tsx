import {
  dismissSheet,
  InsideSheetContext,
  type OpenSheet,
  registerSheet,
  unregisterSheet,
} from '@agimon-ai/po-native-components/shell';
import { type NativeColorToken, withAlpha } from '@agimon-ai/po-theme';
import {
  BottomSheetBackdrop,
  type BottomSheetBackdropProps,
  BottomSheetModal,
  BottomSheetFooter,
  type BottomSheetFooterProps,
  BottomSheetScrollView,
} from '@gorhom/bottom-sheet';
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { BackHandler, Keyboard, Text, View } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';

/** `bg-po-deep/70`, the overlay every web sheet and dialog draws. */
const BACKDROP_ALPHA_PERCENT = 70;

export interface SheetFrameProps {
  open: boolean;
  /** The sheet asked to close: a drag down, a backdrop tap or Android back. */
  onClose: () => void;
  onDismiss?: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  /** False when the content supplies its own Gorhom virtualized scroll owner. */
  scrollable?: boolean;
  /** The sheet holds work not yet saved, so a prompt arriving leaves it open with a note instead of closing it. */
  keep?: boolean;
  /** False prevents swipe-down and backdrop close, routing backdrop tap and Android Back to onCloseAttempt. */
  dismissible?: boolean;
  /** Runs when the person attempts to dismiss via backdrop tap or Android Back while dismissible is false. */
  onCloseAttempt?: () => void;
  /** Fixed heights such as `['58%']`; given, the sheet stops sizing itself to its content. */
  snapPoints?: (string | number)[];
  /** The dimmed overlay that closes the sheet on tap. Off leaves what is behind visible and usable. */
  backdrop?: boolean;
  /** The sheet and footer surface colour. */
  background?: NativeColorToken;
}

export { sheetsYielded, yieldSheets } from '@agimon-ai/po-native-components/shell';

/** The latest footer, read by a footer component whose identity never changes while the sheet lives. */
interface FooterHolder {
  get: () => ReactNode;
  set: (footer: ReactNode) => void;
  subscribe: (listener: () => void) => () => void;
}

function footerHolder(initial: ReactNode): FooterHolder {
  let footer = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => footer,
    set: (next) => {
      if (next === footer) return;
      footer = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function FooterBody({ holder }: { holder: FooterHolder }) {
  const footer = useSyncExternalStore(holder.subscribe, holder.get);
  return <InsideSheetContext.Provider value>{footer}</InsideSheetContext.Provider>;
}

/**
 * The bottom sheet both Sheet and DropdownMenu sit in: a drag handle, sized
 * to its content, closed by dragging down, tapping the backdrop or Android
 * back, clear of the safe area and lifted by the keyboard. Private: the public
 * parts keep bottom-sheet types out of the package API.
 */
export function SheetFrame({
  open,
  onClose,
  onDismiss,
  children,
  scrollable = true,
  footer,
  keep = false,
  dismissible = true,
  onCloseAttempt,
  snapPoints,
  backdrop = true,
  background = 'rail',
}: SheetFrameProps) {
  const { theme } = useUnistyles();
  const insets = useContext(SafeAreaInsetsContext);
  const sheet = useRef<BottomSheetModal>(null);
  const openRef = useRef(open);
  const presented = useRef(false);
  const dismissing = useRef(false);
  const [footerHeight, setFooterHeight] = useState(0);
  const [note, setNote] = useState<string>();
  const latest = useRef({ keep, dismissible, onClose, onCloseAttempt, onDismiss });
  latest.current = { keep, dismissible, onClose, onCloseAttempt, onDismiss };
  const entry = useRef<OpenSheet>({
    keep: () => latest.current.keep,
    close: () => latest.current.onClose(),
    setNote,
  });
  // Gorhom takes the footer as a component; a new one each render would remount its fields mid-typing.
  const footers = useRef<FooterHolder>(undefined);
  footers.current ??= footerHolder(footer);
  const holder = footers.current;
  useLayoutEffect(() => holder.set(footer), [holder, footer]);

  useEffect(() => {
    openRef.current = open;
    if (open && !dismissing.current) {
      presented.current = true;
      registerSheet(entry.current);
      // The keyboard of the field behind would cover the sheet; a field inside it focuses after this.
      Keyboard.dismiss();
      sheet.current?.present();
    } else if (!open) {
      unregisterSheet(entry.current);
      setNote(undefined);
      if (presented.current && !dismissing.current) {
        // A new open waits for native dismissal, otherwise its callback closes the new request.
        dismissing.current = true;
        sheet.current?.dismiss();
      }
    }
  }, [open]);

  useEffect(
    () => () => {
      openRef.current = false;
      unregisterSheet(entry.current);
      dismissSheet?.(entry.current);
    },
    [],
  );

  useEffect(() => {
    if (!open) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (latest.current.dismissible) latest.current.onClose();
      else latest.current.onCloseAttempt?.();
      return true;
    });
    return () => subscription.remove();
  }, [open]);

  const backdropColor = withAlpha(theme.colors.deep, BACKDROP_ALPHA_PERCENT);
  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        appearsOnIndex={0}
        disappearsOnIndex={-1}
        opacity={1}
        pressBehavior={dismissible ? 'close' : 'none'}
        {...(dismissible ? {} : { onPress: () => latest.current.onCloseAttempt?.() })}
        style={[props.style, { backgroundColor: backdropColor }]}
      />
    ),
    [backdropColor, dismissible],
  );

  const footerInset = insets?.bottom ?? 0;
  const surface = theme.colors[background];
  const renderFooter = useCallback(
    (props: BottomSheetFooterProps) => (
      <BottomSheetFooter {...props}>
        <View
          onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}
          style={{ paddingBottom: footerInset, backgroundColor: surface }}
        >
          <FooterBody holder={holder} />
        </View>
      </BottomSheetFooter>
    ),
    [holder, footerInset, surface],
  );
  const backgroundStyle = useMemo(
    () => ({ backgroundColor: surface, borderRadius: theme.borderRadius.lg }),
    [surface, theme.borderRadius.lg],
  );
  const handleIndicatorStyle = useMemo(() => ({ backgroundColor: theme.colors.border }), [theme.colors.border]);
  const onChange = useCallback((index: number) => {
    // present() mounts on the next frame, so an earlier dismiss() may have had nothing to close.
    if (index >= 0 && dismissing.current) sheet.current?.dismiss();
  }, []);
  // A sheet the caller closed is already shut; only a close the sheet started is reported.
  const onSheetDismiss = useCallback(() => {
    const reopen = dismissing.current && openRef.current;
    dismissing.current = false;
    presented.current = false;
    dismissSheet?.(entry.current);
    if (reopen) {
      presented.current = true;
      registerSheet(entry.current);
      sheet.current?.present();
      return;
    }
    if (openRef.current) latest.current.onClose();
    latest.current.onDismiss?.();
  }, []);

  return (
    <BottomSheetModal
      ref={sheet}
      // The library marks the whole sheet as one accessible element, which hides its fields and buttons on iOS.
      accessible={false}
      stackBehavior="push"
      enablePanDownToClose={dismissible}
      topInset={insets?.top ?? 0}
      keyboardBehavior="interactive"
      keyboardBlurBehavior="restore"
      android_keyboardInputMode="adjustResize"
      {...(backdrop ? { backdropComponent: renderBackdrop } : {})}
      {...(snapPoints === undefined ? {} : { snapPoints, enableDynamicSizing: false })}
      {...(footer === undefined ? {} : { footerComponent: renderFooter })}
      backgroundStyle={backgroundStyle}
      handleIndicatorStyle={handleIndicatorStyle}
      onChange={onChange}
      onDismiss={onSheetDismiss}
    >
      {scrollable ? (
        <BottomSheetScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.content,
            { paddingBottom: footer === undefined ? (insets?.bottom ?? 0) : footerHeight },
          ]}
        >
          {note ? <SheetNote note={note} /> : null}
          <InsideSheetContext.Provider value>{children}</InsideSheetContext.Provider>
        </BottomSheetScrollView>
      ) : (
        <>
          {note ? <SheetNote note={note} /> : null}
          <InsideSheetContext.Provider value>{children}</InsideSheetContext.Provider>
        </>
      )}
    </BottomSheetModal>
  );
}

/** A gentle rose line: the person is asked something below, never told to hurry. */
function SheetNote({ note }: { note: string }) {
  return (
    <Text style={styles.note} accessibilityRole="alert">
      {note}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { flexGrow: 1 },
  note: {
    marginHorizontal: theme.spacing(4),
    marginBottom: theme.spacing(2),
    color: theme.colors.magenta,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
