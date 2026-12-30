import { useT } from '@agimon-ai/po-core/native';
import { fontOf, SheetHeader, SheetList, SheetTitle, Spinner } from '@agimon-ai/po-native-components';
import type { PiSessionHistoryItem } from '@agimon-ai/po-web-dashboard/types';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

function when(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? ''
    : at.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** The same list content used by the shell and deterministic design targets. */
export function ResumeSheetView({
  threads,
  error = '',
  busy = null,
  onResume,
  formatDate = when,
}: {
  threads: readonly PiSessionHistoryItem[] | null;
  error?: string;
  busy?: string | null;
  onResume: (id: string) => void;
  formatDate?: (iso: string) => string;
}) {
  const t = useT();
  return (
    <SheetList
      data={threads ?? []}
      keyExtractor={(thread) => thread.id}
      initialNumToRender={12}
      maxToRenderPerBatch={12}
      windowSize={5}
      contentContainerStyle={resumeSheetStyles.resumeBody}
      ListHeaderComponent={
        <>
          <SheetHeader>
            <SheetTitle>{t('native.resume.title', 'Resume a conversation')}</SheetTitle>
          </SheetHeader>
          {error ? (
            <Text style={resumeSheetStyles.error} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
        </>
      }
      ListEmptyComponent={
        threads === null && !error ? (
          <View style={resumeSheetStyles.waiting}>
            <Spinner size="small" color="dim" label={t('native.resume.loading', 'Reading saved conversations')} />
          </View>
        ) : threads !== null && threads.length === 0 ? (
          <Text style={resumeSheetStyles.meta}>
            {t('native.resume.empty', 'No saved conversations for this workspace yet.')}
          </Text>
        ) : undefined
      }
      renderItem={({ item: thread, index }) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('native.resume.thread', 'Resume {name}', {
            name: thread.name || thread.firstMessage || t('native.common.untitled', 'Untitled'),
          })}
          accessibilityState={{ disabled: busy !== null }}
          disabled={busy !== null}
          onPress={() => onResume(thread.id)}
          style={({ pressed }) => [
            resumeSheetStyles.item,
            resumeSheetStyles.threadBorder(index === 0, index === (threads?.length ?? 0) - 1),
            pressed && resumeSheetStyles.pressed,
          ]}
        >
          <View style={resumeSheetStyles.flex}>
            <Text style={resumeSheetStyles.itemTitle} numberOfLines={1}>
              {thread.name || thread.firstMessage || t('native.common.untitled', 'Untitled')}
            </Text>
            <Text style={resumeSheetStyles.meta} numberOfLines={1}>
              {formatDate(thread.updatedAt)}
            </Text>
          </View>
          {busy === thread.id ? <Spinner size="small" color="green" /> : null}
        </Pressable>
      )}
    />
  );
}

export const resumeSheetStyles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1, minWidth: 0 },
    body: { gap: theme.spacing(4) },
    root: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono), textAlign: 'center' },
    field: { gap: theme.spacing(1.5) },
    error: { ...text('sm', theme.colors.red), lineHeight: theme.lineHeightRelaxed.sm },
    meta: text('sm', theme.colors.dim),
    waiting: { alignItems: 'center', paddingVertical: theme.spacing(6) },
    resumeBody: { paddingBottom: theme.spacing(3) },
    threadBorder: (first: boolean, last: boolean) => ({
      marginHorizontal: theme.spacing(4),
      marginTop: first ? theme.spacing(3) : 0,
      borderColor: theme.colors['border-soft'],
      borderLeftWidth: 1,
      borderRightWidth: 1,
      borderTopWidth: first ? 1 : StyleSheet.hairlineWidth,
      borderBottomWidth: last ? 1 : 0,
      borderTopLeftRadius: first ? theme.borderRadius.lg : 0,
      borderTopRightRadius: first ? theme.borderRadius.lg : 0,
      borderBottomLeftRadius: last ? theme.borderRadius.lg : 0,
      borderBottomRightRadius: last ? theme.borderRadius.lg : 0,
    }),
    item: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      minHeight: 52,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
    },
    pressed: { backgroundColor: theme.colors['tint-green'] },
    itemTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
  };
});
