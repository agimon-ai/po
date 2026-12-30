import { useT } from '@agimon-ai/po-core/web';
import { Spinner } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

const WORKING_DELAY_MS = 400;

/** Po's working cue, shown only after a short wait so a quick step does not flash a spinner. */
export function WorkingCue({ portrait = false }: { portrait?: boolean }) {
  const t = useT();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const handle = setTimeout(() => setVisible(true), WORKING_DELAY_MS);
    return () => clearTimeout(handle);
  }, []);
  if (!visible) return null;
  const label = t('webDashboard.quiet.working', 'Po is working');
  return portrait ? (
    <span
      role="status"
      className={`absolute inset-0 rounded-full border-2 border-po-green border-t-transparent motion-safe:animate-spin`}
    >
      <span className="sr-only">{label}</span>
    </span>
  ) : (
    <Spinner label={label} className="size-3.5 text-po-green motion-reduce:animate-none" />
  );
}
