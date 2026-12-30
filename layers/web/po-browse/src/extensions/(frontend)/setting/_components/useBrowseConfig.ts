import type { t as translate } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useRef, useState } from 'react';

import { readBrowseConfig, writeBrowseValue, type BrowseConfig, type BrowseFieldId } from '../_lib/browsePanel';

/** The global browser choices for a self-drawn settings page: read once, saved one change at a time. */
export function useBrowseConfig(
  t: typeof translate,
  { request, requestWithStepUp }: Pick<SettingsPanelProps, 'request' | 'requestWithStepUp'>,
) {
  const [config, setConfig] = useState<BrowseConfig>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const mounted = useRef(false);
  const busy = useRef(false);
  const load = useCallback(async () => {
    // A Retry while a read or save is in flight would race it; one at a time, and never loading and failed at once.
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    setError(undefined);
    const result = await readBrowseConfig(t, request);
    busy.current = false;
    if (!mounted.current) return;
    if (result.ok) {
      setConfig(result.config);
      setError(undefined);
    } else {
      setConfig(undefined);
      setError(result.error);
    }
    setLoading(false);
  }, [request, t]);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const change = async (id: BrowseFieldId, value: string | null) => {
    if (busy.current || loading || !config) return;
    busy.current = true;
    setSaving(true);
    setError(undefined);
    const result = await writeBrowseValue(t, requestWithStepUp, id, value, config.hash);
    if (!mounted.current) {
      busy.current = false;
      return;
    }
    if (result.ok) setConfig(result.config);
    else {
      if (result.conflict) {
        const fresh = await readBrowseConfig(t, request);
        if (!mounted.current) return;
        setConfig(fresh.ok ? fresh.config : undefined);
      }
      setError(result.error);
    }
    busy.current = false;
    setSaving(false);
  };

  return {
    values: config?.values ?? {},
    loading: loading || !config,
    saving,
    error,
    onRetry: () => void load(),
    onChange: (id: BrowseFieldId, value: string | null) => void change(id, value),
  };
}
