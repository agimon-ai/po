import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { type ReactNode, useRef, useState } from 'react';

import type { McpServerScope, McpServerTargetOption } from '../../../../../types/webMcp';
import { addMcpServer, type McpRequest } from '../_lib/mcpSettingsApi';
import { McpAddServerDialog } from './McpAddServerDialog';

export interface McpAddServerButtonProps {
  scope: McpServerScope;
  /** Required for the repository scope. */
  repositoryId?: string;
  /** Repository scope only: the workspace and its writable plugins, from the catalog. */
  targets?: readonly McpServerTargetOption[];
  existingNames: readonly string[];
  request?: McpRequest;
  requestWithStepUp: McpRequest;
  disabled?: boolean;
  /** Keeps the dialog outside an optional menu, so closing the menu cannot unmount it. */
  renderTrigger?: (onOpen: () => void) => ReactNode;
  onCloseAutoFocus?: (event: Event) => void;
  /** Runs after the hub saved the server, so the page can read its list again. */
  onAdded: (name: string) => void;
  /** Whether this host can run local command servers. Defaults to true for older hosts. */
  allowLocalCommands?: boolean;
}

/** "Add server" and the dialog it opens; the dialog mounts fresh each time, so it never reopens half filled. */
export function McpAddServerButton({
  scope,
  repositoryId,
  targets,
  existingNames,
  request,
  requestWithStepUp,
  disabled = false,
  onAdded,
  renderTrigger,
  onCloseAutoFocus,
  allowLocalCommands = true,
}: McpAddServerButtonProps) {
  const t = useT();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const onOpen = () => {
    if (disabled) return;
    setError(undefined);
    setOpen(true);
  };

  return (
    <>
      {renderTrigger ? (
        renderTrigger(onOpen)
      ) : (
        <Button
          ref={triggerRef}
          variant="outline"
          size="sm"
          disabled={disabled}
          data-testid="mcp-add-server"
          onClick={onOpen}
        >
          {t('mcp.ui.addServer', 'Add server')}
        </Button>
      )}
      {open ? (
        <McpAddServerDialog
          open
          onOpenChange={(next) => {
            if (!pending) setOpen(next);
          }}
          onCloseAutoFocus={
            onCloseAutoFocus ??
            ((event) => {
              event.preventDefault();
              triggerRef.current?.focus();
            })
          }
          request={request}
          scope={scope}
          targets={targets}
          existingNames={existingNames}
          pending={pending}
          error={error}
          allowLocalCommands={allowLocalCommands}
          onSubmit={({ name, entry, trusted, environmentId, secretFields, target }) => {
            setPending(true);
            setError(undefined);
            void addMcpServer(requestWithStepUp, {
              scope,
              ...(repositoryId ? { repositoryId } : {}),
              ...(scope === 'repository' && target ? { target } : {}),
              name,
              entry,
              trusted,
              ...(secretFields.length > 0 ? { secretFields, environmentId } : {}),
            })
              .catch(() => ({ error: t('mcp.ui.theServerCouldNotBeAdded', 'The server could not be added.') }))
              .then((result) => {
                setPending(false);
                if ('error' in result) {
                  setError(result.error);
                  return;
                }
                setOpen(false);
                onAdded(name);
              });
          }}
        />
      ) : null}
    </>
  );
}
