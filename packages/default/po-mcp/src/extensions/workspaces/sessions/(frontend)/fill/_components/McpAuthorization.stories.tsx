import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Button,
  CheckIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  KebabIcon,
  Label,
} from '@agimon-ai/po-web-components';
import type { CSSProperties } from 'react';

// Static approval targets: no OAuth requests, configuration writes, or credential clearing.
const AUTHORIZATION_URL = 'https://github.com/login/oauth/authorize?client_id=story-fixture';
const noop = () => {};
type Scheme = 'light' | 'dark';
type State = 'preparing' | 'waiting' | 'blocked' | 'completed' | 'failed' | 'unauthorize';

function themeStyle(scheme: Scheme): CSSProperties {
  return {
    ...themeCssVariables(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!),
    colorScheme: scheme,
  };
}

function ServerActionsTarget({ authorized = true, scheme = 'light' }: { authorized?: boolean; scheme?: Scheme }) {
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6" style={themeStyle(scheme)}>
      <section className="max-w-md" aria-label="MCP servers">
        <h3 className="mb-4 text-lg font-semibold text-po-hi">MCP servers</h3>
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1 text-base font-semibold text-po-text">github</span>
          <span className="text-sm text-po-dim">{authorized ? 'Connected' : 'Needs sign-in'}</span>
          {authorized ? (
            <span className="flex items-center gap-1 text-sm text-po-green">
              <CheckIcon aria-hidden className="size-4" /> Authorized
            </span>
          ) : null}
          <DropdownMenu open modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Actions for GitHub">
                <KebabIcon aria-hidden className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" style={themeStyle(scheme)}>
              <DropdownMenuItem>{authorized ? 'Reauthorize' : 'Authorize'}</DropdownMenuItem>
              {authorized ? <DropdownMenuItem>Unauthorize</DropdownMenuItem> : null}
              <DropdownMenuItem>Edit</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive">Remove</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <p className="mt-2 text-sm text-po-dim">{authorized ? '2 tools available' : 'Authorize to use this server.'}</p>
      </section>
    </div>
  );
}

function AuthorizationTarget({ state = 'waiting', scheme = 'light' }: { state?: State; scheme?: Scheme }) {
  const complete = state === 'completed';
  const unauthorize = state === 'unauthorize';
  const hasLink = state === 'waiting' || state === 'blocked';
  const description = {
    preparing: 'Preparing sign-in. Po opens the provider tab automatically when the browser allows it.',
    waiting: 'Finish signing in on GitHub in the tab Po opened.',
    blocked: 'Your browser blocked the sign-in tab. Open GitHub below to continue.',
    completed: 'You can now use this server in Po.',
    failed: 'Authorization did not finish. Try again when you are ready.',
    unauthorize: 'Disconnect this session and clear the saved authorization. The server stays configured.',
  }[state];
  return (
    <div className="min-h-screen w-screen bg-po-bg" style={themeStyle(scheme)}>
      <Dialog open onOpenChange={noop}>
        <DialogContent style={themeStyle(scheme)}>
          <DialogHeader dismissible>
            <div className="flex min-w-0 flex-col gap-2">
              <DialogTitle>
                {complete ? 'GitHub authorized' : unauthorize ? 'Unauthorize GitHub?' : 'Authorize GitHub'}
              </DialogTitle>
              <DialogDescription>{description}</DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody>
            {hasLink ? (
              <div className="flex flex-col gap-3">
                <Label htmlFor="mcp-authorization-link">Authorization link</Label>
                <Input id="mcp-authorization-link" value={AUTHORIZATION_URL} readOnly />
                <Button variant="outline" size="sm" className="self-start">
                  Copy link
                </Button>
              </div>
            ) : complete ? (
              <p className="flex items-center gap-2 text-base text-po-green">
                <CheckIcon aria-hidden className="size-4" /> Authorization complete.
              </p>
            ) : unauthorize ? (
              <p className="text-base leading-relaxed text-po-dim">
                The saved credential is shared. Other sessions stay connected, but may need to sign in again when they
                reconnect. This does not revoke access at GitHub.
              </p>
            ) : state === 'failed' ? (
              <p role="alert" className="text-base text-po-red">
                The provider did not complete authorization.
              </p>
            ) : (
              <output className="text-base text-po-dim">Preparing the authorization link…</output>
            )}
          </DialogBody>
          <DialogFooter className="border-t border-po-border-soft px-4 py-3">
            {!complete ? <Button variant="ghost">Cancel</Button> : null}
            {hasLink ? <Button variant={state === 'blocked' ? 'primary' : 'outline'}>Open GitHub</Button> : null}
            {complete ? <Button variant="primary">Done</Button> : null}
            {state === 'failed' ? <Button variant="primary">Retry authorization</Button> : null}
            {unauthorize ? <Button variant="danger">Unauthorize</Button> : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const meta = { title: 'Mcp/Authorization', tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <ServerActionsTarget /> };
export const UnauthorizedMenu = { render: () => <ServerActionsTarget authorized={false} /> };
export const AuthorizedMenuDark = { render: () => <ServerActionsTarget scheme="dark" /> };
export const Preparing = { render: () => <AuthorizationTarget state="preparing" /> };
export const Waiting = { render: () => <AuthorizationTarget /> };
export const WaitingDark = { render: () => <AuthorizationTarget scheme="dark" /> };
export const PopupBlocked = { render: () => <AuthorizationTarget state="blocked" /> };
export const Completed = { render: () => <AuthorizationTarget state="completed" /> };
export const Failed = { render: () => <AuthorizationTarget state="failed" /> };
export const Unauthorize = { render: () => <AuthorizationTarget state="unauthorize" /> };
export const UnauthorizeDark = { render: () => <AuthorizationTarget state="unauthorize" scheme="dark" /> };
