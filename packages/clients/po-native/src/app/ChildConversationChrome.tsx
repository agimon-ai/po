import { type ChildConversationSpec, useT } from '@agimon-ai/po-core/native';
import {
  Button,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetBody,
  fontOf,
} from '@agimon-ai/po-native-components';
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { TabHeaderContext } from '../components/tabHeader';

type Page = 'menu' | 'details' | { id: string };
/** The native stack owns Back. A second sheet must wait for native dismissal, not merely open=false. */
export function ChildConversationChrome({
  spec,
  children,
  authorized,
  canControl,
}: {
  spec: ChildConversationSpec;
  children: ReactNode;
  authorized: () => boolean;
  canControl: () => boolean;
}) {
  const setHeader = useContext(TabHeaderContext);
  const t = useT();
  const [page, setPage] = useState<Page>('menu');
  const [open, setOpen] = useState(false);
  const next = useRef<Page | undefined>(undefined);
  const show = (value: Page) => {
    setPage(value);
    setOpen(true);
  };
  const afterDismiss = (value: Page) => {
    next.current = value;
    setOpen(false);
  };
  const actions = t('native.child.actions', 'Conversation actions');
  const details = t('native.child.details', 'Details');
  const hasMenu = !!(spec.menu?.length || spec.details || spec.back);
  const subtitle = spec.status?.label ?? spec.identity.phase;
  useLayoutEffect(() => {
    setHeader?.({
      subtitle,
      action: hasMenu ? (
        <Button size="icon-md" variant="ghost" accessibilityLabel={actions} onPress={() => show('menu')}>
          •••
        </Button>
      ) : undefined,
    });
    return () => setHeader?.({});
  }, [setHeader, subtitle, hasMenu, actions]);
  const selected = typeof page === 'object' ? spec.menu?.find((item) => item.id === page.id) : undefined;
  const confirmation = selected?.confirm;
  return (
    <>
      <View style={styles.row}>
        <Text style={styles.name} numberOfLines={1}>
          {spec.identity.name}
        </Text>
        <Text style={styles.id}>{spec.identity.shortId}</Text>
        {spec.primaryAction ? (
          <Button
            onPress={() => {
              if (authorized()) spec.primaryAction?.onPress();
            }}
          >
            {spec.primaryAction.label}
          </Button>
        ) : null}
      </View>
      {children}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          onDismiss={() => {
            const target = next.current;
            next.current = undefined;
            if (target && authorized()) show(target);
          }}
        >
          <SheetHeader>
            <SheetTitle>
              {page === 'menu' ? actions : page === 'details' ? details : (confirmation?.title ?? actions)}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            {page === 'menu' ? (
              <>
                {spec.back ? (
                  <Button
                    size="card"
                    onPress={() => {
                      setOpen(false);
                      spec.back?.onPress();
                    }}
                  >
                    {spec.back.label}
                  </Button>
                ) : null}
                {spec.details ? (
                  <Button size="card" onPress={() => afterDismiss('details')}>
                    {details}
                  </Button>
                ) : null}
                {spec.menu?.map((action) => (
                  <Button
                    size="card"
                    key={action.id}
                    disabled={action.disabled || (action.tone === 'danger' && !canControl())}
                    onPress={() => {
                      if (!authorized() || action.disabled || (action.tone === 'danger' && !canControl())) return;
                      if (action.confirm) afterDismiss({ id: action.id });
                      else {
                        setOpen(false);
                        void action.onPress();
                      }
                    }}
                  >
                    {action.label}
                  </Button>
                ))}
              </>
            ) : page === 'details' ? (
              spec.details
            ) : confirmation && selected ? (
              <>
                <Text style={styles.name}>{confirmation.description}</Text>
                <Button
                  size="card"
                  variant={selected.tone === 'danger' ? 'danger' : 'primary'}
                  disabled={selected.disabled || !canControl()}
                  onPress={() => {
                    setOpen(false);
                    if (canControl() && !selected.disabled) void selected.onPress();
                  }}
                >
                  {confirmation.confirmLabel}
                </Button>
                <Button size="card" onPress={() => setOpen(false)}>
                  {confirmation.cancelLabel ?? t('native.common.cancel', 'Cancel')}
                </Button>
              </>
            ) : null}
          </SheetBody>
        </SheetContent>
      </Sheet>
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: theme.spacing(4),
    minHeight: 44,
    gap: theme.spacing(2),
  },
  name: { flexShrink: 1, color: theme.colors.hi, fontFamily: fontOf(theme.fontFamily.sans) },
  id: { flexShrink: 0, color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.mono) },
}));
