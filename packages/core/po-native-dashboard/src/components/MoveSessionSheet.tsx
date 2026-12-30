import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  CheckIcon,
  fontOf,
  ListRow,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { richText } from './richText';

export function MoveSessionSheet({
  name,
  workspaceName,
  destinations,
  moving = false,
  blocked = false,
  error,
  onClose,
  onMove,
}: {
  name: string;
  workspaceName: string;
  destinations: readonly { id: string; name: string; root: string }[];
  moving?: boolean;
  blocked?: boolean;
  error?: string;
  onClose: () => void;
  onMove: (workspaceId: string) => void;
}) {
  const [selected, setSelected] = useState(destinations[0]?.id ?? '');
  const t = useT();
  return (
    <Sheet open onOpenChange={(next) => !next && !moving && onClose()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{t('nativeDashboard.moveSession.title', 'Move to workspace')}</SheetTitle>
        </SheetHeader>
        <SheetBody style={styles.body}>
          <Text style={styles.meta}>
            {richText(
              t('nativeDashboard.moveSession.lead', 'Move {name} from {workspace}. Your conversation stays with you.', {
                workspace: workspaceName,
              }),
              { name: <Text style={styles.strong}>{name}</Text> },
            )}
          </Text>
          <Text style={styles.meta}>
            {t('nativeDashboard.moveSession.destinations', 'Workspaces on this computer')}
          </Text>
          {destinations.length === 0 ? (
            <Text style={styles.text}>
              {t('nativeDashboard.moveSession.noDestinations', 'No other workspaces available on this computer.')}
            </Text>
          ) : (
            <View accessibilityLabel={t('nativeDashboard.moveSession.destinationLabel', 'Destination workspace')}>
              {destinations.map((workspace) => (
                <ListRow
                  key={workspace.id}
                  title={workspace.name}
                  description={<Text style={styles.path}>{workspace.root}</Text>}
                  selected={selected === workspace.id}
                  disabled={moving || blocked}
                  disclosure={false}
                  accessibilityLabel={`${workspace.name}, ${workspace.root}`}
                  trailing={selected === workspace.id ? <CheckIcon size={18} color="green" /> : undefined}
                  onPress={() => setSelected(workspace.id)}
                />
              ))}
            </View>
          )}
          <Text style={styles.meta}>
            {t(
              'nativeDashboard.moveSession.restartNote',
              'Po restarts in the destination folder with its settings and permissions. Working files stay where they are.',
            )}
          </Text>
          {blocked ? (
            <Text style={styles.warning}>
              {t('nativeDashboard.moveSession.blocked', 'Stop the current run before moving this session.')}
            </Text>
          ) : null}
          {error ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {t(
                'nativeDashboard.moveSession.error',
                'Could not confirm the move. Reopen the session to check its workspace. {error}',
                { error },
              )}
            </Text>
          ) : null}
          {moving ? (
            <Text accessibilityLiveRegion="polite" style={styles.meta}>
              {t('nativeDashboard.moveSession.moving', 'Moving {name} to {destination} and reloading Po…', {
                name,
                destination: destinations.find((workspace) => workspace.id === selected)?.name ?? '',
              })}
            </Text>
          ) : null}
          <Button
            variant="primary"
            size="lg"
            disabled={moving || blocked || !destinations.some((workspace) => workspace.id === selected)}
            onPress={() => onMove(selected)}
            loading={moving}
            loadingLabel={t('nativeDashboard.moveSession.movingShort', 'Moving')}
          >
            {t('nativeDashboard.moveSession.submit', 'Move and reload')}
          </Button>
          <Button variant="ghost" size="lg" disabled={moving} onPress={onClose}>
            {t('nativeDashboard.moveSession.cancel', 'Cancel')}
          </Button>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing(3) },
  text: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.text },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  strong: { fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  path: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.red },
  warning: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.yellow },
}));
