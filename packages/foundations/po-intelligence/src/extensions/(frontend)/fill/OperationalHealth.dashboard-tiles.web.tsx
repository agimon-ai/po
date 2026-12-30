import { defineFill, t, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { healthModel, type HealthProps } from '../_lib/healthModel';
function OperationalHealth({ homeSnapshot }: WebPluginSlotProps & HealthProps) {
  const [open, setOpen] = useState(false);
  const { rows, summary, hasRisks } = healthModel(homeSnapshot, t);
  if (!hasRisks) return null;

  return (
    <>
      <h2 className="font-semibold">{t('intelligence.health.title', 'Team health')}</h2>
      <p>{summary}</p>
      {open && rows.map((row) => <p key={row.id}>{row.detail}</p>)}
      {rows.length > 0 && (
        <Button variant="outline" className="min-h-11" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('intelligence.health.hide', 'Hide details') : t('intelligence.health.details', 'Details')}
        </Button>
      )}
    </>
  );
}
export default defineFill({
  slot: 'dashboard-tiles',
  id: 'operational-health',
  order: 12,
  data: {
    version: 1,
    get title() {
      return t('intelligence.health.title', 'Team health');
    },
    size: 'wide',
    surfaces: ['home'],
    homeSection: 'health',
  },
  component: OperationalHealth,
});
