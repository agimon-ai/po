import { t } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';

import { SwitchRow } from './SettingsFields';
import { Group, Row, SectionPage } from './SettingsScreen';

/*
 * App updates: whether a computer's activity update installs on the next start or waits for the person,
 * and per computer the waiting update and the one kept version to roll back or forward to.
 */

export interface UpdatesHost {
  id: string;
  label: string;
  /** An update is on this phone, waiting for the next start or, when held, for the person. */
  pending: boolean;
  held: boolean;
  /** The kept version: `older` rolls back, `newer` rolls forward. */
  previous?: 'older' | 'newer';
  busy?: boolean;
  onInstall: () => void;
  onSwap: () => void;
}

export interface UpdatesScreenProps {
  auto: boolean;
  onAuto: (auto: boolean) => void;
  hosts: readonly UpdatesHost[];
}

export function UpdatesScreen({ auto, onAuto, hosts }: UpdatesScreenProps) {
  return (
    <SectionPage
      lede={t(
        'native.updates.lede',
        'Your computers send updates for their activity. Po keeps the version you used before, so you can go back.',
      )}
    >
      <Group label={t('native.updates.installing', 'Installing')}>
        <SwitchRow
          title={t('native.updates.auto', 'Install automatically')}
          description={
            auto
              ? t('native.updates.auto.on', 'Updates install the next time you open Po.')
              : t('native.updates.auto.off', 'Po asks first. An update waits here until you install it.')
          }
          value={auto}
          onValueChange={onAuto}
          last
        />
      </Group>
      {hosts.length === 0 ? (
        <Group label={t('native.updates.computers', 'Computers')}>
          <Row
            title={t('native.updates.none', 'No computer connected')}
            description={t('native.updates.none.detail', 'Versions show here while a computer is connected.')}
            last
          />
        </Group>
      ) : (
        hosts.map((host) => (
          <Group key={host.id} label={host.label}>
            {host.pending ? (
              <Row
                title={t('native.updates.ready', 'Update ready')}
                description={
                  host.held
                    ? t('native.updates.ready.held', 'Waiting for you to install it.')
                    : t('native.updates.ready.next', 'Installs the next time you open Po.')
                }
                last={host.previous === undefined}
              >
                <Button variant="primary" size="sm" disabled={host.busy} onPress={host.onInstall}>
                  {t('native.updates.installNow', 'Install now')}
                </Button>
              </Row>
            ) : null}
            {host.previous ? (
              <Row
                title={
                  host.previous === 'older'
                    ? t('native.updates.previous', 'Previous version kept')
                    : t('native.updates.newer', 'Newer version kept')
                }
                description={
                  host.previous === 'older'
                    ? t('native.updates.previous.detail', 'Go back to the version you used before.')
                    : t('native.updates.newer.detail', 'You rolled back. Return to the newer version.')
                }
                last
              >
                <Button variant="outline" size="sm" disabled={host.busy} onPress={host.onSwap}>
                  {host.previous === 'older'
                    ? t('native.updates.rollBack', 'Roll back')
                    : t('native.updates.rollForward', 'Roll forward')}
                </Button>
              </Row>
            ) : null}
            {!host.pending && !host.previous ? (
              <Row
                title={t('native.updates.current', 'Up to date')}
                description={t('native.updates.current.detail', 'No update is waiting.')}
                last
              />
            ) : null}
          </Group>
        ))
      )}
    </SectionPage>
  );
}
