// Synthetic, in-memory review states. No provider, storage or runtime integrations.
import { useState } from 'react';

const host = 'Studio Mac';
const workspace = 'Studio Mac / Atlas';
const session = 'Studio Mac / Atlas / Release notes';
const vault = 'Studio Mac · Personal Vault · This computer';
const linear = 'Atlas · mcp.linear.app · Personal Vault on Studio Mac';
export const environments = ['Default', 'Development', 'Production', 'Work'];
export type Step =
  | 'Directory'
  | 'Vault'
  | 'Catalog'
  | 'Create'
  | 'Override'
  | 'Region'
  | 'Created'
  | 'Pinned'
  | 'Saved'
  | 'Reset'
  | 'Offline'
  | 'Conflict'
  | 'Grant'
  | 'ActiveGrant'
  | 'Revoked'
  | 'Denied'
  | 'Attention'
  | 'Resolved'
  | 'Admin'
  | 'Affected'
  | 'Approved'
  | 'Menu'
  | 'Groups'
  | 'Switch'
  | 'Checking'
  | 'Busy'
  | 'Workspace'
  | 'Credentials'
  | 'Accounts'
  | 'Unverified'
  | 'Login'
  | 'DefaultLogin'
  | 'Waiting'
  | 'Refresh'
  | 'Run'
  | 'Allowed'
  | 'Removal'
  | 'Scheduled'
  | 'Restored';
type Action = [label: string, next: Step, variant?: 'primary' | 'danger-outline'];
type Row = [title: string, detail: string, action?: Action];
interface Screen {
  title: string;
  scope: string;
  note?: string;
  rows?: Row[];
  actions?: Action[];
  field?: string;
}

const screens = {
  Directory: {
    title: 'Settings',
    scope: host,
    field: 'Search settings',
    rows: [['Vault & environments', 'Sign-ins, secrets and settings on Studio Mac', ['Open', 'Vault']]],
  },
  Vault: {
    title: 'Vault & environments',
    scope: vault + ' · Protected',
    note: 'Browsing does not switch a session. Profiles use their session’s environment.',
    field: 'Find a secret, sign-in or setting',
    rows: [
      ['Linear · Atlas', 'Personal account · From Default', ['Sign in for Work', 'Login']],
      ['Reports / API key', 'From Default · ••••••••', ['Override in Work', 'Override']],
      ['Region · Sydney', 'Saved in Work · Not a secret', ['Edit region', 'Region']],
    ],
    actions: [
      ['Manage environments', 'Catalog'],
      ['Plugin access', 'ActiveGrant'],
    ],
  },
  Catalog: {
    title: 'Manage environments',
    scope: vault,
    rows: [
      ['Default', 'Permanent fallback for missing values', ['Inspect', 'Vault']],
      ['Development', 'Host preference · Sessions following Studio Mac use this environment.'],
      ['Production', 'Key: production'],
    ],
    note: 'Pinned sessions keep their choice.',
    actions: [
      ['Add an environment', 'Create', 'primary'],
      ['Change preference', 'Admin'],
    ],
  },
  Create: {
    title: 'Add an environment',
    scope: host,
    field: 'Label',
    note: 'Use a unique name. The key stays the same if you rename the environment.',
    actions: [
      ['Create', 'Created', 'primary'],
      ['Cancel', 'Catalog'],
    ],
  },
  Created: { title: 'Environment created', scope: host, note: 'New sessions still follow the host preference.' },
  Region: {
    title: 'Edit region in Work',
    scope: host,
    field: 'Region',
    note: 'Not a secret. Only Region changes in Work.',
    actions: [
      ['Save region', 'Vault', 'primary'],
      ['Reset to Default', 'Reset', 'danger-outline'],
      ['Cancel', 'Vault'],
    ],
  },
  Override: {
    title: 'Override in Work',
    scope: vault,
    rows: [['Reports / API key', 'Work currently uses Default. Saving affects Work only.']],
    field: 'New value',
    note: 'Enter a value to save. Default stays unchanged.',
    actions: [
      ['Save in Work', 'Saved', 'primary'],
      ['Cancel', 'Vault'],
    ],
  },
  Saved: { title: 'Override saved', scope: vault, rows: [['Reports / API key', 'Saved in Work · ••••••••']] },
  Reset: {
    title: 'Use Default for Region?',
    scope: vault,
    note: 'Work sessions will use the region from Default. Other settings stay unchanged.',
    actions: [
      ['Reset region', 'Scheduled', 'danger-outline'],
      ['Cancel', 'Vault'],
    ],
  },
  Offline: {
    title: 'Can’t reach account Vault',
    scope: 'Studio Mac · Personal Vault · Account',
    note: 'Source unknown. No fallback applied. Reconnect to check again.',
    actions: [['Try again', 'Vault', 'primary']],
  },
  Conflict: {
    title: 'The Work value changed',
    scope: vault,
    note: 'Someone updated Reports / API key. Reload before entering a new value. Nothing was saved.',
    actions: [['Reload', 'Override', 'primary']],
  },
  Grant: {
    title: 'Allow Reports to use a Production key?',
    scope: session + ' · Work',
    rows: [
      ['Reports / API key', 'Saved in Production · Personal Vault on this computer'],
      ['Read weekly totals', 'Only for reports.example'],
      ['Access ends in 15 minutes', 'No switch or access to other keys.'],
    ],
    note: 'This is outside Work and its Default fallback. Revoking stops new uses, not requests already sent.',
    actions: [
      ['Allow for 15 minutes', 'ActiveGrant', 'primary'],
      ['Deny', 'Denied'],
    ],
  },
  ActiveGrant: {
    title: 'Plugin access',
    scope: session + ' · Work',
    rows: [
      [
        'Reports · Production',
        'Read weekly totals · reports.example · 14 minutes left',
        ['Revoke', 'Revoked', 'danger-outline'],
      ],
    ],
    note: 'Only Reports has this permission. Revoking cannot undo requests already sent.',
  },
  Revoked: {
    title: 'Access revoked',
    scope: session,
    note: 'Reports can no longer use this grant. Requests already sent are unchanged.',
  },
  Denied: { title: 'Request denied', scope: session, note: 'No action sent. The session stays in Work.' },
  Attention: {
    title: 'Needs attention',
    scope: 'Home / All hosts',
    rows: [
      ['Finish Linear sign-in', 'Studio Mac · Atlas · Release notes · Work', ['Continue', 'Login']],
      ['Finish Linear sign-in', 'Studio Mac · Atlas · Project notes · Work', ['Continue', 'Resolved']],
      ['Review host preference', 'Studio Mac · Owner approval', ['Review', 'Admin']],
    ],
  },
  Resolved: {
    title: 'Request resolved',
    scope: 'Studio Mac / Atlas / Project notes',
    note: 'This request was resolved on another device.',
    actions: [['Back to Home', 'Attention']],
  },
  Admin: {
    title: 'Review host preference',
    scope: 'Studio Mac · Help request · Owner approval · Revision 12',
    rows: [
      [
        'Development → Work',
        '2 sessions follow Studio Mac. Their sign-ins may change.',
        ['View affected sessions', 'Affected'],
      ],
      ['1 pinned session', 'No change. Default remains the fallback.'],
    ],
    note: 'No change until approved. If the preference or its impact changes, review again.',
    actions: [
      ['Approve once', 'Approved', 'primary'],
      ['Reject', 'Attention'],
    ],
  },
  Affected: {
    title: 'Affected sessions',
    scope: host,
    rows: [
      ['Release notes', 'Atlas · Follows host'],
      ['Project notes', 'Atlas · Follows host'],
    ],
    actions: [['Back to review', 'Admin']],
  },
  Approved: {
    title: 'Host preference changed',
    scope: host,
    note: '2 sessions now follow Work. Pinned sessions did not change.',
  },
  Menu: {
    title: 'Release notes',
    scope: workspace,
    actions: [
      ['Groups', 'Groups'],
      ['Environment: Development…', 'Switch'],
    ],
  },
  Groups: { title: 'Groups', scope: session, note: 'No groups yet.', actions: [['Back', 'Menu']] },
  Switch: {
    title: 'Session environment',
    scope: session,
    rows: [
      ['Follow host · Development', 'Current'],
      ['Default', 'Pin to the permanent fallback'],
      ['Development', 'Keep this pin even if the host changes'],
      ['Production', 'Pin to this session'],
      ['Work', 'Pin to this session'],
    ],
    note: 'Only Release notes will change. Linear will still use Personal from Default. Region will change to Sydney.',
    actions: [
      ['Switch to Work', 'Accounts', 'primary'],
      ['Cancel', 'Menu'],
      ['Manage environments', 'Catalog'],
    ],
  },
  Pinned: {
    title: 'Environment updated',
    scope: session,
    note: 'Other sessions are unchanged.',
    actions: [['Undo', 'Menu']],
  },
  Checking: {
    title: 'Checking environment…',
    scope: session,
    note: 'Checking whether the environment changed...',
    actions: [['Check status', 'Accounts', 'primary']],
  },
  Busy: {
    title: 'Switch unavailable',
    scope: session,
    note: 'This server could not switch right now. Try again shortly.',
    actions: [['Close', 'Menu']],
  },
  Workspace: {
    title: 'MCP servers',
    scope: workspace + ' · Workspace configuration · .mcp.json',
    rows: [
      [
        'Linear · mcp.linear.app',
        'Connected · Personal account · This computer',
        ['Sign in for Default', 'DefaultLogin'],
      ],
    ],
    note: 'Choose where to save this sign-in. This choice applies once and does not switch sessions.',
    actions: [
      ['Sign in for Work', 'Login'],
      ['Add server', 'Credentials'],
    ],
  },
  Credentials: {
    title: 'Add an MCP server',
    scope: workspace + ' · .mcp.json',
    rows: [
      ['Remote server', 'reports.example'],
      ['Vault reference', 'Reports / API key'],
      ['Preview for Work', 'Personal Vault · This computer · From Default'],
    ],
    note: 'Only the reference is saved. Each session uses its own environment.',
    actions: [
      ['Save reference', 'Workspace', 'primary'],
      ['Cancel', 'Workspace'],
    ],
  },
  Accounts: {
    title: 'Context · Pinned to Work',
    scope: session,
    rows: [
      ['Switched to Work', 'Other sessions are unchanged.', ['Undo', 'Menu']],
      ['Linear · Atlas', 'Personal account · From Default', ['Sign in for Work', 'Login']],
      ['Reports', 'API key · From Default', ['Manage', 'Vault']],
    ],
    note: 'A Work sign-in affects Work sessions in Atlas using Linear.',
  },
  Unverified: {
    title: 'Sign in again',
    scope: linear,
    note: 'We couldn’t verify the account. Previous record kept. No account selected.',
    actions: [['Sign in for Work', 'Login', 'primary']],
  },
  Login: {
    title: 'Sign in to Linear for Work',
    scope: linear,
    rows: [
      [
        'Waiting for the browser',
        'This saves the new sign-in for Work sessions in Atlas using Linear. Default keeps its sign-in.',
      ],
    ],
    note: 'Cancel leaves the current sign-in unchanged.',
    actions: [
      ['Open sign-in page', 'Waiting', 'primary'],
      ['Check status', 'Run'],
      ['Cancel', 'Accounts'],
    ],
  },
  DefaultLogin: {
    title: 'Sign in to Linear for Default',
    scope: linear,
    note: 'Sessions using Default or inheriting its Linear sign-in may change accounts.',
    actions: [
      ['Open sign-in page', 'Waiting', 'primary'],
      ['Cancel', 'Workspace'],
    ],
  },
  Waiting: { title: 'Finish sign-in in your browser', scope: linear, note: 'Preview only. No provider contacted.' },
  Refresh: {
    title: 'Can’t confirm refresh',
    scope: linear,
    note: 'Check status before trying again. No other account was used.',
    actions: [['Check again', 'Unverified', 'primary']],
  },
  Run: {
    title: 'Review action',
    scope: session,
    rows: [
      ['Linear · Work', 'Company account · Saved in Work on Studio Mac'],
      ['List issues', 'Atlas · Company · mcp.linear.app · Read only'],
    ],
    actions: [
      ['Allow once', 'Allowed', 'primary'],
      ['Reject', 'Denied'],
    ],
  },
  Allowed: { title: 'Action approved once', scope: session, note: 'Linear · Work · List issues only.' },
  Removal: {
    title: 'Use Default instead?',
    scope: linear,
    note: 'Work sessions in Atlas using Linear will use Personal from Default. This does not revoke provider access.',
    actions: [
      ['Keep Work', 'Run'],
      ['Remove override', 'Scheduled', 'danger-outline'],
    ],
  },
  Scheduled: {
    title: 'Removal scheduled',
    scope: vault,
    note: 'The local override will be removed in 30 seconds. Provider access is unchanged.',
    actions: [['Undo', 'Restored', 'primary']],
  },
  Restored: { title: 'Removal cancelled', scope: vault, note: 'Work keeps its override.' },
} satisfies Record<Step, Screen>;

export function useJourney(initial: Step) {
  const [step, setStep] = useState(initial);
  const [environment, setEnvironment] = useState('Work');
  const [pin, setPin] = useState('Work');
  const [value, setValue] = useState(initial === 'Region' ? 'Sydney' : '');
  const screen: Screen = { ...screens[step] };
  if (step === 'Switch') {
    screen.rows = screens.Switch.rows.map(([name, detail]): Row =>
      name === pin ? [name, 'Selected'] : [name, detail, ['Choose', 'Switch']],
    );
    if (pin !== 'Work') {
      screen.note = 'Only Release notes will change. Linear will use Personal from Default. Region will use Default.';
      screen.actions = [
        [pin === screens.Switch.rows[0][0] ? 'Keep following host' : 'Pin to ' + pin, 'Pinned', 'primary'],
        ['Cancel', 'Menu'],
      ];
    }
  }
  if (step === 'Pinned') screen.title = pin === screens.Switch.rows[0][0] ? 'Following host' : 'Pinned to ' + pin;
  if (step === 'Create')
    screen.rows = [
      [
        'Key',
        value
          .toLowerCase()
          .trim()
          .replace(/[^a-z0-9]+/g, '-') || 'Enter a label to preview its key',
      ],
    ];
  const browsing = step === 'Vault';
  const search = browsing || step === 'Directory';
  const rows: Row[] =
    browsing && environment !== 'Work'
      ? [
          [
            'Linear · Atlas',
            environment === 'Default' ? 'Personal account · Saved in Default' : 'Personal account · From Default',
          ],
          ['Reports / API key', environment === 'Default' ? 'Saved in Default' : 'From Default'],
        ]
      : (screen.rows ?? []);
  function navigate(next: Step, row?: string) {
    if (step === 'Switch' && next === 'Switch' && row) {
      setPin(row);
      return;
    }
    if (step === 'Catalog' && next === 'Vault') setEnvironment('Default');
    setValue(next === 'Region' ? 'Sydney' : '');
    setStep(next);
  }
  return {
    screen,
    step,
    browsing,
    environment,
    setEnvironment,
    value,
    setValue,
    navigate,
    rows: search ? rows.filter(([name]) => name.toLowerCase().includes(value.toLowerCase())) : rows,
    disabled: !!screen.field && !search && !value.trim(),
    search,
  };
}
