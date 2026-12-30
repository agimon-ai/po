import type { PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { CloudAccountStatus } from '@agimon-ai/po-identity/desktopAccount';
import { contextBridge, ipcRenderer } from 'electron';

/**
 * The entire desktop surface offered to the cockpit.
 *
 * The renderer loads the same loopback origin the browser cockpit does, so
 * links (`target="_blank"` goes to the real browser) and directory browsing
 * (served by the web proxy) need no bridge. What is here: the platform marker,
 * the app version, this device's identity, and the Po Cloud account calls whose
 * session stays in the main process.
 *
 * The main process admits each call only from the cockpit's top frame on its
 * loopback origin, and asks the person in a native dialog before a Team write
 * or a pairing proof. Anything added here is privilege the cockpit does not
 * have in a browser, so it should earn its place against a concrete caller.
 */
/** The sign-in Desktop started: the code its browser page shows, and that page. */
interface CloudSignInStart {
  code: string;
  url: string;
  expiresAt?: number;
  browserFailed?: boolean;
}

declare const __PO_CLOUD_SIGN_IN__: boolean;

const bridge = {
  platform: 'desktop' as const,
  version: (): Promise<string> => ipcRenderer.invoke('po:version') as Promise<string>,
  identity: {
    read: (): Promise<{ metadata: PoClientMetadata; persistent: boolean }> => ipcRenderer.invoke('po:identity-read'),
    async updateName(name: unknown, timestamp?: number): Promise<{ metadata: PoClientMetadata; persistent: boolean }> {
      await ipcRenderer.invoke('po:identity-update-name', name, timestamp);
      return await ipcRenderer.invoke('po:identity-read');
    },
    onChange(listener: () => void): () => void {
      const changed = (): void => listener();
      ipcRenderer.on('po:identity-changed', changed);
      return () => ipcRenderer.removeListener('po:identity-changed', changed);
    },
  },
  ...(__PO_CLOUD_SIGN_IN__ && {
    /** Po Cloud "Sign in with Po": the browser approves, the main process holds the session. Its caller is the cockpit. */
    cloud: {
      signIn: (): Promise<CloudSignInStart> => ipcRenderer.invoke('po:cloud-sign-in') as Promise<CloudSignInStart>,
      /** With `code`, these three act only on that attempt, so a stale caller never touches a newer sign-in. */
      openSignIn: (code?: string): Promise<void> => ipcRenderer.invoke('po:cloud-open-sign-in', code) as Promise<void>,
      waitForSignIn: (code?: string): Promise<CloudAccountStatus> =>
        ipcRenderer.invoke('po:cloud-wait-sign-in', code) as Promise<CloudAccountStatus>,
      cancelSignIn: (code?: string): Promise<void> =>
        ipcRenderer.invoke('po:cloud-cancel-sign-in', code) as Promise<void>,
      signOut: (): Promise<CloudAccountStatus> =>
        ipcRenderer.invoke('po:cloud-sign-out') as Promise<CloudAccountStatus>,
      async switchTeam(org: string): Promise<CloudAccountStatus> {
        if (typeof org !== 'string' || !org.trim()) throw new Error('Choose an authorized team.');
        return ipcRenderer.invoke('po:cloud-switch-team', org);
      },
      acceptIdentityChange: (org?: string): Promise<CloudAccountStatus> =>
        ipcRenderer.invoke('po:cloud-accept-identity-change', org),
      status: (): Promise<CloudAccountStatus> => ipcRenderer.invoke('po:cloud-status') as Promise<CloudAccountStatus>,
      /** Fires after a sign-in, a sign-out or a Team change from any window, so each one reads `status` again. */
      onChange(listener: () => void): () => void {
        const changed = (): void => listener();
        ipcRenderer.on('po:cloud-changed', changed);
        return () => ipcRenderer.removeListener('po:cloud-changed', changed);
      },
      /** One Team page call (`TeamCall` from `@agimon-ai/po-identity/team`); the main process holds the session. */
      team: (call: unknown): Promise<unknown> => ipcRenderer.invoke('po:cloud-team', call) as Promise<unknown>,
      /** A one-use proof for a pending pairing. The account cookie stays in main. */
      pairingProof: (request: unknown): Promise<{ proof: string; expiresAt: number }> =>
        ipcRenderer.invoke('po:account-pairing-proof', request) as Promise<{ proof: string; expiresAt: number }>,
    },
  }),
};

contextBridge.exposeInMainWorld('poDesktop', bridge);

export type PoDesktopBridge = typeof bridge;
