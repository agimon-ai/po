import { useT } from '@agimon-ai/po-core/web';
import { Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@agimon-ai/po-web-components';
import { useEffect, useId, useState } from 'react';

import { type McpEnvironment, type McpRequest, readMcpEnvironments } from '../_lib/mcpSettingsApi';

export function useMcpEnvironments(request?: McpRequest) {
  const [profiles, setProfiles] = useState<McpEnvironment[] | null>();
  useEffect(() => {
    if (!request) return;
    let current = true;
    void readMcpEnvironments(request).then(
      (result) => {
        if (current) setProfiles(result);
      },
      () => {
        if (current) setProfiles(null);
      },
    );
    return () => {
      current = false;
    };
  }, [request]);
  return profiles;
}

export function McpCredentialTarget({
  profiles,
  value,
  onChange,
  disabled,
}: {
  profiles: McpEnvironment[] | null | undefined;
  value?: string;
  onChange: (value: string | undefined) => void;
  disabled: boolean;
}) {
  const t = useT();
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{t('mcp.ui.credentialTarget', 'Credentials for this action')}</Label>
      <Select
        value={value ?? 'default'}
        disabled={disabled || !profiles?.length}
        onValueChange={(next) => onChange(next === 'default' ? undefined : next)}
      >
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="default">{t('mcp.ui.defaultEnvironment', 'Default')}</SelectItem>
          {profiles?.map((profile) => (
            <SelectItem key={profile.id} value={profile.id}>
              {profile.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-sm text-po-dim">
        {profiles === null
          ? t('mcp.ui.environmentUnavailable', 'Other environments are unavailable.')
          : t('mcp.ui.actionOnly', 'This choice applies once and does not switch sessions.')}
      </p>
    </div>
  );
}
