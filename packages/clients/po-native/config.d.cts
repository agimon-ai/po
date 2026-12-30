import type { ExpoConfig } from 'expo/config';
export function createNativeConfig(options?: {
  name?: string;
  bundleIdentifier?: string;
  androidPackage?: string;
  appGroup?: string;
  scheme?: string;
  identityIssuer?: string;
  defaultIdentityIssuer?: string;
  apnsEnvironment?: 'development' | 'production';
}): ExpoConfig;
