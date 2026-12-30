import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

/** False while the app is in the background, so polling can stop. */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setVisible(state === 'active'));
    return () => subscription.remove();
  }, []);
  return visible;
}
