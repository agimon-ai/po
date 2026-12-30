import { Button, Input, SheetTitle, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ReviewSheetProps } from '../_lib/storyReviewSheet';
const advisory =
  'Advisory check by Po. Human target approval is separate, and implementation always requires separate human authorization before coding or removing mockup.';
export function StoryReviewSheet(props: ReviewSheetProps) {
  const {
    title,
    subsystem,
    metadata,
    status,
    audit,
    frames,
    frame,
    setFrame,
    issues,
    index,
    select,
    selected,
    toggle,
    note,
    updateNote,
    category,
    outcome,
    reason,
    after,
    compare,
    approval,
    openApproval,
    inspection,
    preview,
    image,
    imageError,
    retryImage,
    pins,
    disabled,
    canRequest,
    busy,
    run,
  } = props;
  const issue = issues[index];
  const showIssues = issues.length > 0;
  const retrying = outcome === 'Requested (pending)' || outcome === 'Requested (failed)';
  const [ratio, setRatio] = useState(1);
  return (
    <View style={s.sheet}>
      <View style={s.handle} />
      <View style={s.row}>
        <SheetTitle style={s.flex}>{title}</SheetTitle>
        <Text style={s.badge}>{subsystem}</Text>
      </View>
      <Text style={s.meta}>{metadata}</Text>
      <Text style={s.bold}>{status}</Text>
      {preview ?? (
        <View style={s.canvas}>
          {image ? (
            <View style={{ aspectRatio: ratio }}>
              <Image
                source={{ uri: image }}
                style={{ width: '100%', height: '100%' }}
                accessibilityLabel={frames[frame]}
                onLoad={({ nativeEvent: { source } }) => setRatio(source.width / source.height)}
              />
              {pins?.map((pin) => (
                <Pressable
                  key={pin.index}
                  accessibilityRole="button"
                  accessibilityLabel={pin.message}
                  onPress={() => select(pin.index)}
                  hitSlop={12}
                  style={[{ position: 'absolute' }, pin.style, index === pin.index && s.box]}
                >
                  <Text style={s.pin}>{pin.index + 1}</Text>
                </Pressable>
              ))}
            </View>
          ) : imageError ? (
            <Button style={s.action} onPress={retryImage}>
              Retry · {imageError}
            </Button>
          ) : (
            <Text style={s.copy}>Loading frame…</Text>
          )}
        </View>
      )}
      <View style={[s.row, !preview && { flexWrap: 'wrap' }]}>
        {frames.map((name, i) => (
          <Button
            key={i}
            style={[s.action, !!preview && s.flex, frame === i && s.current]}
            accessibilityState={{ selected: frame === i }}
            onPress={() => setFrame(i)}
          >
            {name}
          </Button>
        ))}
      </View>
      {showIssues && (
        <>
          <View style={s.row}>
            <Text style={[s.bold, s.flex]}>{category}</Text>
            <Text style={s.badge}>{outcome}</Text>
          </View>
          {issues.length > 1 &&
            !preview &&
            issues.map((other, i) => (
              <Button style={s.action} key={i} accessibilityState={{ selected: i === index }} onPress={() => select(i)}>
                {i + 1}. {other.title}
              </Button>
            ))}
          {issue ? (
            <>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: selected }}
                onPress={toggle}
                style={[s.row, s.action]}
              >
                <Text style={[s.copy, s.flex]}>
                  {selected ? '☑' : '☐'} {index + 1}. {issue.title}
                </Text>
                <Text style={s.badge}>{issue.measure}</Text>
              </Pressable>
              <Input
                key={index}
                accessibilityLabel={'Note on ' + issue.target}
                value={note}
                onChangeText={updateNote}
              />
            </>
          ) : (
            <Text style={s.copy}>No findings in this frame.</Text>
          )}
          {reason && <Text style={s.copy}>{reason}</Text>}
        </>
      )}
      <Text style={s.meta}>{audit}</Text>
      {showIssues &&
        (outcome === 'Open' || retrying ? (
          <Button onPress={() => run?.('fix')} style={s.action} variant="primary" disabled={!canRequest || disabled}>
            {retrying ? 'Retry original request' : 'Ask Po to fix selected'}
          </Button>
        ) : (
          <View style={s.row}>
            {compare && (
              <Button style={[s.action, s.flex]} onPress={() => compare(!after)}>
                {after ? 'Show before' : 'Show after'}
              </Button>
            )}
            <Button
              onPress={() => run?.(outcome.startsWith('Requested') ? 'confirm' : 'reopen')}
              style={[s.action, s.flex]}
              disabled={disabled}
            >
              {!outcome.startsWith('Requested') ? 'Reopen' : 'Confirm addressed'}
            </Button>
          </View>
        ))}
      <View style={s.row}>
        <Button onPress={() => run?.('rerun')} style={[s.flex, s.action]} disabled={busy}>
          Review again
        </Button>
        {showIssues && (
          <Button
            onPress={() => run?.('propose-rule')}
            style={[s.flex, s.action]}
            disabled={disabled || !canRequest || retrying}
          >
            Propose style rule
          </Button>
        )}
      </View>
      <View style={s.approval}>
        <Text style={s.bold}>Target approval{openApproval ? '' : ' · ' + approval}</Text>
        {openApproval && (
          <Button onPress={openApproval} style={s.action}>
            {approval}
          </Button>
        )}
        {inspection && (
          <>
            <Text style={s.copy}>{inspection}</Text>
          </>
        )}
        <Text style={s.copy}>{advisory}</Text>
      </View>
    </View>
  );
}
export const s = StyleSheet.create((t: PoNativeTheme) => ({
  phone: { width: 393, minHeight: 852, backgroundColor: t.colors.bg, paddingTop: t.spacing(3) },
  sheet: {
    flex: 1,
    gap: t.spacing(2),
    padding: t.spacing(4),
    backgroundColor: t.colors.panel,
    borderTopLeftRadius: t.borderRadius.lg,
    borderTopRightRadius: t.borderRadius.lg,
  },
  handle: {
    height: t.spacing(1),
    width: t.spacing(10),
    backgroundColor: t.colors.border,
    alignSelf: 'center',
    borderRadius: t.borderRadius.md,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: t.spacing(2) },
  flex: { flex: 1 },
  action: { minHeight: 44 },
  copy: {
    fontFamily: fontOf(t.fontFamily.sans),
    fontSize: t.fontSize.sm,
    lineHeight: t.lineHeight.sm,
    color: t.colors.text,
  },
  meta: { fontSize: t.fontSize.sm, color: t.colors.dim },
  bold: { fontSize: t.fontSize.base, fontWeight: t.fontWeight.semibold, color: t.colors.hi },
  badge: {
    backgroundColor: t.colors.rail,
    paddingHorizontal: t.spacing(2),
    paddingVertical: t.spacing(1),
    fontSize: t.fontSize.xs,
    borderRadius: t.borderRadius.md,
    color: t.colors.hi,
  },
  canvas: { backgroundColor: t.colors.bg, padding: t.spacing(3), borderRadius: t.borderRadius.md },
  preview: {
    padding: t.spacing(3),
    gap: t.spacing(2),
    borderRadius: t.borderRadius.md,
    backgroundColor: t.colors.panel,
  },
  target: { minHeight: 44, justifyContent: 'center', padding: t.spacing(1), borderRadius: t.borderRadius.md },
  box: { borderColor: t.colors.selected, borderWidth: 2 },
  field: {
    paddingHorizontal: t.spacing(4),
    height: 32,
    justifyContent: 'center',
    borderRadius: t.borderRadius.sm,
    borderWidth: 1,
    borderColor: t.colors.border,
  },
  invite: { backgroundColor: t.colors.selected },
  fixed: { height: 44, borderColor: t.colors.selected, borderWidth: 2 },
  light: { color: t.colors['on-selected'] },
  pin: {
    position: 'absolute',
    top: -t.spacing(2),
    right: -t.spacing(2),
    textAlign: 'center',
    width: t.spacing(6),
    lineHeight: t.spacing(6),
    color: t.colors['on-selected'],
    backgroundColor: t.colors.selected,
    borderRadius: t.borderRadius.lg,
    borderColor: t.colors.panel,
    borderWidth: 1,
  },
  current: { borderColor: t.colors.selected, backgroundColor: t.colors['tint-green'] },
  approval: { borderTopWidth: 1, borderColor: t.colors.border, paddingTop: t.spacing(3), gap: t.spacing(2) },
}));
