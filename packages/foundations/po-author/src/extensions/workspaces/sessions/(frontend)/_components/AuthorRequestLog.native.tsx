import { useT } from '@agimon-ai/po-core/native';
import { Badge, Button, fontOf, SectionLabel } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { anchorLabel, progressLabel, requestInstruction } from '../_lib/authorRequestPresentation';
import type { AuthorRequestRecord } from '../_lib/authorViewportTypes';

function RequestRecord({ request }: { request: AuthorRequestRecord }) {
  const t = useT();
  const instruction = requestInstruction(request.requestText);
  return (
    <View style={s.card}>
      <Text style={s.path}>{request.documentPath}</Text>
      <Badge
        tone={
          request.status === 'FAILED'
            ? 'red'
            : request.status === 'CHANGING'
              ? 'yellow'
              : request.status === 'COMPLETE' || request.status === 'CHANGED'
                ? 'green'
                : 'neutral'
        }
      >
        {progressLabel(request, t)}
      </Badge>
      {request.regions.map((region) => (
        <View key={region.id} style={s.location}>
          <SectionLabel>{t('author.ui.where', 'Where')}</SectionLabel>
          <Text style={s.body}>
            {t('author.ui.anchorRevision', '{anchor} \u00b7 revision {revision}', {
              anchor: anchorLabel(region.anchor, t),
              revision: request.revision,
            })}
          </Text>
          {region.quote ? <Text style={s.body}>{region.quote}</Text> : null}
          <Text style={s.secondary}>{region.comment}</Text>
        </View>
      ))}
      {request.currentOperation || request.error ? (
        <Text style={s.body}>{request.error || request.currentOperation}</Text>
      ) : null}
      {request.error && request.currentOperation ? <Text style={s.body}>{request.currentOperation}</Text> : null}
      <SectionLabel>{t('author.ui.requestHowToChange', 'Request · how to change')}</SectionLabel>
      <Text style={s.body}>{instruction || t('author.ui.noAdditionalInstruction', 'No additional instruction.')}</Text>
    </View>
  );
}

/** Presentation only. The caller supplies history already isolated to its session and document. */
export function AuthorRequestLog({ requests }: { requests: readonly AuthorRequestRecord[] }) {
  const t = useT();
  const [earlierOpen, setEarlierOpen] = useState(false);
  const latest = requests.at(-1);
  const earlier = requests.slice(0, -1).reverse();
  return (
    <View style={s.content}>
      {latest ? (
        <RequestRecord request={latest} />
      ) : (
        <Text style={s.secondary}>{t('author.ui.noRequestsOrChangesYet', 'No requests or changes yet.')}</Text>
      )}
      {earlier.length ? (
        <>
          <Button
            variant="ghost"
            accessibilityState={{ expanded: earlierOpen }}
            onPress={() => setEarlierOpen(!earlierOpen)}
          >
            {t('author.ui.earlierRequests', 'Earlier requests ({count})', { count: earlier.length })}
          </Button>
          {earlierOpen ? earlier.map((request) => <RequestRecord key={request.id} request={request} />) : null}
        </>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create((theme: PoNativeTheme) => ({
  content: { gap: theme.spacing(3) },
  body: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
  },
  secondary: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  path: { color: theme.colors.text, fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm },
  card: {
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.panel,
  },
  location: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors['tint-magenta'],
  },
}));
