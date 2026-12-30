import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';
const meta = { title: 'Web/Home/OperationalHealth', tags: ['style-system', 'mockup'] };
export default meta;
function OperationalHealth({ healthy = false, late = false }: { healthy?: boolean; late?: boolean }) {
  const [details, setDetails] = useState(false);
  const theme = builtinTheme('po-one-light');
  return (
    <div
      className="w-full max-w-sm bg-po-bg p-4 font-sans text-po-text"
      style={{ ...(theme ? themeCssVariables(theme) : {}), colorScheme: 'light' }}
    >
      {' '}
      <section className="space-y-2 rounded-xl border border-po-border bg-po-panel p-4">
        {' '}
        <h2 className="font-semibold">Team health</h2>
        <p>{healthy ? 'Release on track' : 'Release at risk · Build due at ' + (late ? '09:40' : '10:00')}</p>
        {!healthy && (
          <>
            {details && <p>Registry timeout blocks Build, Test and Package.</p>}{' '}
            <Button className="min-h-11" variant="outline" onClick={() => setDetails(!details)}>
              {details ? 'Hide details' : 'Details'}
            </Button>
          </>
        )}
      </section>
    </div>
  );
}
export const TileHealthy = { render: () => <OperationalHealth healthy /> };
export const TileShared = { render: () => <OperationalHealth /> };
export const TileOverdue = { render: () => <OperationalHealth late /> };
