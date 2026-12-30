import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';
import { useState, type ReactNode, type CSSProperties } from 'react';

import { sessionAudience, type SharingAccess, type SharingPerson } from '../../lib/sessionSharing';
export interface InventoryRow {
  id: string;
  name: string;
  host: 'This Mac' | 'Cloud';
  remote: 'Your phone' | 'Cloud sign-in' | 'Off' | 'Unknown';
  access?: SharingAccess & { crossPersonChat?: boolean };
  readers?: readonly SharingPerson[];
}
export function SessionInventoryView({
  rows,
  initial,
  theme,
  review,
}: {
  rows: InventoryRow[];
  initial?: string;
  theme?: CSSProperties;
  review?: (row: InventoryRow, close: () => void) => ReactNode;
}) {
  const t = useT();
  const labels = {
    'All hosts': t('webDashboard.inventory.allHosts', 'All hosts'),
    'All audiences': t('webDashboard.inventory.allAudiences', 'All audiences'),
    'This Mac': t('webDashboard.inventory.local', 'This Mac'),
    Cloud: t('webDashboard.inventory.cloud', 'Cloud'),
    Team: t('webDashboard.inventory.team', 'Team'),
    'Only you': t('webDashboard.inventory.only', 'Only you'),
    'Named readers': t('webDashboard.inventory.named', 'Named readers'),
    Unknown: t('webDashboard.inventory.unknown', 'Unknown'),
    Off: t('webDashboard.inventory.off', 'Off'),
    'Your phone': t('webDashboard.inventory.phone', 'Your phone'),
    'Cloud sign-in': t('webDashboard.inventory.signIn', 'Cloud sign-in'),
  };
  const [selected, select] = useState(initial);
  const [sharing, setSharing] = useState(false);
  const [host, setHost] = useState('All hosts');
  const [audience, setAudience] = useState('All audiences');

  const active = rows.find((row) => row.id === selected);
  const visible = rows.filter(
    (row) =>
      (host === 'All hosts' || host === row.host) &&
      (audience === 'All audiences' || audience === sessionAudience(row.access)),
  );
  return (
    <main style={theme} className="min-h-screen bg-po-bg p-4 font-sans text-base text-po-hi">
      <section className="mx-auto max-w-4xl">
        <h1 className="text-xl font-semibold">{t('webDashboard.inventory.title', 'Sessions')}</h1>
        <div className="my-4 flex flex-wrap gap-3">
          <select
            aria-label={t('webDashboard.inventory.runs', 'Runs on')}
            className="rounded-md border border-po-border bg-po-panel p-2"
            value={host}
            onChange={(e) => setHost(e.target.value)}
          >
            <option value="All hosts">{labels['All hosts']}</option>
            <option value="This Mac">{labels['This Mac']}</option>
            <option value="Cloud">{labels['Cloud']}</option>
          </select>
          <select
            aria-label={t('webDashboard.inventory.read', 'Can read')}
            className="rounded-md border border-po-border bg-po-panel p-2"
            value={audience}
            onChange={(e) => setAudience(e.target.value)}
          >
            <option value="All audiences">{labels['All audiences']}</option>
            <option value="Only you">{labels['Only you']}</option>
            <option value="Named readers">{labels['Named readers']}</option>
            <option value="Team">{labels['Team']}</option>
            <option value="Unknown">{labels['Unknown']}</option>
          </select>
        </div>
        {visible.map((row) => (
          <article key={row.id} className="grid gap-2 border-t border-po-border py-4 sm:grid-cols-4 sm:items-center">
            <button className="text-left font-semibold text-po-green hover:underline" onClick={() => select(row.id)}>
              {row.name}
            </button>
            {[
              [t('webDashboard.inventory.runs', 'Runs on'), labels[row.host]],
              [t('webDashboard.inventory.remote', 'Remote access'), labels[row.remote]],
              [t('webDashboard.inventory.read', 'Can read'), labels[sessionAudience(row.access)]],
            ].map(([label, value]) => (
              <div key={label} className="flex justify-between gap-2 sm:block">
                <p className="text-sm text-po-dim">{label}</p>
                {value}
              </div>
            ))}
          </article>
        ))}
        {!visible.length && <p role="status">{t('webDashboard.inventory.empty', 'No sessions match both filters.')}</p>}
      </section>
      {active && !sharing && (
        <Dialog open onOpenChange={(open) => !open && select(undefined)}>
          <DialogContent style={theme}>
            <DialogHeader dismissible closeLabel={t('webDashboard.inventory.close', 'Close session info')}>
              <div>
                <DialogTitle>{t('webDashboard.inventory.info', 'Session info')}</DialogTitle>
                <DialogDescription>{active.name}</DialogDescription>
              </div>
            </DialogHeader>
            <DialogBody>
              <div className="space-y-4">
                <div>
                  <h3 className="font-semibold">{t('webDashboard.inventory.runs', 'Runs on')}</h3>
                  {active.host === 'This Mac'
                    ? t('webDashboard.inventory.localBody', 'This Mac stores the conversation locally.')
                    : t(
                        'webDashboard.inventory.cloudBody',
                        'Cloud stores the conversation. Readers do not need access to your Mac.',
                      )}
                </div>
                <div>
                  <h3 className="font-semibold">{t('webDashboard.inventory.remote', 'Remote access')}</h3>
                  {active.remote === 'Your phone'
                    ? t(
                        'webDashboard.inventory.phoneBody',
                        'You can open it on your phone. This does not give teammates access.',
                      )
                    : labels[active.remote]}
                </div>
                <div>
                  <h3 className="font-semibold">{t('webDashboard.inventory.read', 'Can read')}</h3>
                  {active.readers?.length ? (
                    <>
                      <p>
                        {t('webDashboard.inventory.count', 'You and {count} named readers, not the whole team.', {
                          count: active.readers.length,
                        })}
                      </p>
                      <ul>
                        {active.readers.map((person) => (
                          <li key={person.subject}>{person.name}</li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    labels[sessionAudience(active.access)]
                  )}
                </div>
              </div>
            </DialogBody>
            <DialogFooter>
              {review &&
                active.host === 'Cloud' &&
                active.access?.owner?.org &&
                active.access.level === 'own' &&
                active.access.namedOnly === true &&
                active.access.crossPersonChat === true && (
                  <Button onClick={() => setSharing(true)}>
                    {t('webDashboard.inventory.review', 'Review sharing')}
                  </Button>
                )}
              <Button variant="primary" onClick={() => select(undefined)}>
                {t('webDashboard.inventory.done', 'Done')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {sharing && active && review?.(active, () => setSharing(false))}
    </main>
  );
}
