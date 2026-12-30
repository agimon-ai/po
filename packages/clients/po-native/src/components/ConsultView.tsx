import { t } from '@agimon-ai/po-core/native';
import { Button, Input } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';

import type { nativeConsult } from '../app/nativeConsult';
import { sessionChoicesStyles as styles } from './SessionChoicesView';

export function ConsultView({ consult }: { consult: ReturnType<typeof nativeConsult> }) {
  const [profile, setProfile] = useState('');
  const [version, setVersion] = useState('');
  const [question, setQuestion] = useState('');
  const [preview, setPreview] = useState(false);
  const { status } = consult;
  if (status) {
    const running = status === 'running' || status === 'queued';
    const messages = {
      unknown: t('native.consult.unknown', 'Delivery uncertain. Check the receipt before asking again.'),
      not_seen: t('native.consult.notSeen', 'Unavailable. No receipt found.'),
      expired: t('native.consult.expired', 'Receipt expired. Check the conversation before asking again.'),
      interrupted: t('native.consult.interrupted', 'Interrupted. Partial replies stay separate.'),
      cancelled: t('native.consult.cancelled', 'Cancelled. Partial replies stay separate.'),
      failed: t('native.consult.failed', 'Consult failed.'),
      completed: t('native.consult.complete', 'Completed. Look for the tagged consult reply in the conversation.'),
      running: t('native.consult.running', 'Consult running'),
      queued: t('native.consult.queued', 'Consult queued'),
    };
    return (
      <View style={styles.list}>
        <Text accessibilityRole="alert" style={styles.meta}>
          {messages[status]}
        </Text>
        <Text style={styles.meta}>{t('native.consult.noFallback', 'Your usual assistant was not asked instead.')}</Text>
        {(running || status === 'unknown' || status === 'interrupted') && (
          <Button variant="outline" onPress={consult.check}>
            {t('native.consult.check', 'Check receipt')}
          </Button>
        )}
        {running ? (
          <Button variant="outline" onPress={() => consult.cancel()}>
            {t('native.consult.cancel', 'Cancel consult')}
          </Button>
        ) : consult.canReset ? (
          <Button
            variant="outline"
            onPress={() => {
              setPreview(false);
              setQuestion('');
              consult.reset();
            }}
          >
            {t('native.consult.new', 'New question')}
          </Button>
        ) : null}
      </View>
    );
  }
  const name = t('native.consult.id', 'Profile ID');
  const pin = t('native.consult.version', 'Profile version');
  const prompt = t('native.consult.question', 'Your question');
  return (
    <View style={styles.list}>
      {preview ? (
        <>
          <Text style={styles.itemLabel}>
            {profile} · {version}
          </Text>
          <Text style={styles.itemLabel}>{question}</Text>
          <Text style={styles.meta}>
            {t(
              'native.consult.context',
              'One turn with this question only. No tools, People-only notes or memory writes. The reply will appear in this conversation. Your assistant stays the same.',
            )}
          </Text>
          <Button onPress={() => consult.ask(profile, version, question)}>
            {t('native.consult.send', 'Ask {profile} once', { profile })}
          </Button>
          <Button variant="outline" onPress={() => setPreview(false)}>
            {t('native.consult.edit', 'Edit question')}
          </Button>
        </>
      ) : (
        <>
          <Input
            accessibilityLabel={name}
            placeholder={name}
            autoCapitalize="none"
            value={profile}
            onChangeText={setProfile}
            maxLength={256}
          />
          <Input
            accessibilityLabel={pin}
            placeholder={pin}
            autoCapitalize="none"
            value={version}
            onChangeText={setVersion}
            maxLength={256}
          />
          <Input
            accessibilityLabel={prompt}
            placeholder={prompt}
            value={question}
            onChangeText={setQuestion}
            multiline
            maxLength={16384}
          />
          <Button
            disabled={!profile.trim() || !version.trim() || !question.trim()}
            onPress={() => {
              setProfile(profile.trim());
              setVersion(version.trim());
              setPreview(true);
            }}
          >
            {t('native.consult.review', 'Review question')}
          </Button>
        </>
      )}
    </View>
  );
}
