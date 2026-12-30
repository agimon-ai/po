import { useStore } from '@tanstack/react-store';
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';

import { loadHost } from '../../services/deviceTrust';
import { createPairing } from '../controllers/pairing';
import { appLifecycle } from '../routes/shared';
import type { AppNavigation } from '../routes/types';
import { useIdentity } from './IdentityProvider';

type Pairing = ReturnType<typeof createPairing>;

const PairingContext = createContext<Pairing | undefined>(undefined);

export function usePairing(): Pairing {
  const pairing = useContext(PairingContext);
  if (!pairing) throw new Error('usePairing must be used inside PairingController.');
  return pairing;
}

/**
 * Owns the one pairing attempt. It sits above the runtime, which reports a failed boot here and stops pairing
 * before it closes the hosts.
 */
export function PairingController({ navigation, children }: { navigation: AppNavigation; children: ReactNode }) {
  const { connection } = useIdentity();
  const [pairing] = useState(() =>
    createPairing({
      hosts: connection.current,
      loadHost,
      lifecycle: appLifecycle,
      onPaired: connection.paired,
      screen: {
        shown: () => navigation.getCurrentRoute?.()?.name === 'AddHost',
        open: () => navigation.navigate('AddHost'),
        close: () => navigation.goBack(),
      },
    }),
  );
  const { busy: pairingBusy, committing: commitLocked } = useStore(pairing.store);

  // Dispatch Back only after the navigation guard has seen the unlocked render.
  useEffect(() => {
    if (!pairingBusy && !commitLocked) pairing.afterSettled();
  }, [pairingBusy, commitLocked, pairing]);
  return <PairingContext.Provider value={pairing}>{children}</PairingContext.Provider>;
}
