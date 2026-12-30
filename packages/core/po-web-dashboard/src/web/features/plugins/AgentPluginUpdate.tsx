import { useT } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState } from 'react';

import type { AgentPluginPin, ExternalPluginsView } from '../../../types/plugins';
import { agentPluginPin, changeExternalPlugin } from '../../lib/pluginMarketplaceApi';
import { AgentPluginUpdateView } from './AgentPluginUpdateView';

const samePin = (left: AgentPluginPin, right: AgentPluginPin) =>
  left.origin === right.origin &&
  left.package === right.package &&
  left.version === right.version &&
  left.integrity === right.integrity;

/** Mounted per plugin and selected scope. Refreshing the candidate never changes an open confirmation. */
export function AgentPluginUpdate({
  name,
  installed: installedValue,
  candidate: candidateValue,
  scopeLabel,
  workspaceId,
  disabled,
  onView,
}: {
  name: string;
  installed: unknown;
  candidate: unknown;
  scopeLabel: string;
  workspaceId?: string;
  disabled: boolean;
  onView: (view: ExternalPluginsView) => void;
}) {
  const t = useT();
  const [review, setReview] = useState<{ installed: AgentPluginPin; expected: AgentPluginPin }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const installed = agentPluginPin(installedValue);
  const candidate = agentPluginPin(candidateValue);
  const valid =
    installed &&
    candidate &&
    installed.origin === candidate.origin &&
    installed.package === candidate.package &&
    !samePin(installed, candidate);
  if (!valid && !review) return null;
  const shownInstalled = installed ?? review!.installed;
  const shownCandidate = candidate ?? review!.expected;
  const changed =
    review !== undefined &&
    (!valid || !samePin(review.expected, shownCandidate) || !samePin(review.installed, shownInstalled));
  const confirm = async () => {
    if (!review || changed || disabled || writing.current || error) return;
    writing.current = true;
    setBusy(true);
    const token = ++generation.current;
    const result = await changeExternalPlugin(
      'update',
      { plugin: name, expected: { ...review.expected } },
      workspaceId,
    );
    writing.current = false;
    if (token !== generation.current) return;
    setBusy(false);
    if (result.ok) {
      setReview(undefined);
      onView(result.value);
    } else
      setError(
        t('webDashboard.plugins.update.failed', '{error} Cancel and review the update again.', { error: result.error }),
      );
  };
  return (
    <AgentPluginUpdateView
      name={name}
      installedVersion={shownInstalled.version}
      version={shownCandidate.version}
      {...(review
        ? {
            review: {
              installedVersion: review.installed.version,
              version: review.expected.version,
              scopeLabel,
              origin: new URL(review.expected.origin).host,
            },
          }
        : {})}
      disabled={disabled || changed}
      busy={busy}
      {...(changed
        ? {
            error: t(
              'webDashboard.plugins.update.changed',
              'This update changed. Cancel and review the current release.',
            ),
          }
        : error
          ? { error }
          : {})}
      onReview={() => {
        if (!valid || !installed || !candidate || disabled || writing.current) return;
        setError(undefined);
        setReview({ installed: { ...installed }, expected: { ...candidate } });
      }}
      onCancel={() => {
        if (writing.current) return;
        setReview(undefined);
        setError(undefined);
      }}
      onConfirm={() => void confirm()}
    />
  );
}
