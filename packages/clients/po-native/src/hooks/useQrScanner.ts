import { useCameraPermissions } from 'expo-camera';
import { useEffect, useRef, useState } from 'react';
import { AppState, Linking } from 'react-native';

export function useQrScanner(focused: boolean, busy: boolean, onPair: (url: string) => void, onAccepted?: () => void) {
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [permission, requestPermission, getPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [denied, setDenied] = useState(false);
  const [rescan, setRescan] = useState(false);
  const active = useRef(false);
  active.current = focused && foreground && !busy;
  const [locked, setLocked] = useState(false);
  useEffect(() => {
    if (!locked) return;
    const timer = setTimeout(() => setLocked(false), 1000);
    return () => clearTimeout(timer);
  }, [locked]);
  const blockedUntil = useRef(0);
  const submit = (url: string) => {
    if (!active.current || Date.now() < blockedUntil.current || url.trim().length === 0) return;
    blockedUntil.current = Date.now() + 1000;
    setLocked(true);
    setScanning(false);
    onAccepted?.();
    onPair(url.trim());
  };
  const scan = async () => {
    if (!active.current || locked) return false;
    if (permission?.granted !== true) {
      const result = await requestPermission();
      if (!result.granted) {
        setDenied(true);
        return false;
      }
    }
    setDenied(false);
    setScanning(true);
    return true;
  };
  const scanRef = useRef(scan);
  scanRef.current = scan;
  useEffect(() => {
    if (busy || !rescan) return;
    setRescan(false);
    void scanRef.current();
  }, [busy, rescan]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      const visible = state === 'active';
      if (!visible) active.current = false;
      setForeground(visible);
      if (visible) void getPermission?.();
    });
    return () => subscription.remove();
  }, [getPermission]);

  useEffect(
    () => () => {
      active.current = false;
    },
    [],
  );
  return {
    permission,
    denied,
    scanning,
    foreground,
    locked,
    submit,
    scan,
    setRescan,
    openSettings: () => Linking.openSettings(),
  };
}
