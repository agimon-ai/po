import * as nativeCore from '@agimon-ai/po-core/native';
import type { WebPluginRuntime } from '@agimon-ai/po-core/native';
import { localHostId, qualifyHostId, transportForHost as hubTransportForHost } from '@agimon-ai/po-web-dashboard/core';

// Binds po-core's nativeApiTransport before the map below can hand po-core/native to a composition.
import { apiTransportForHost, transportForHost } from '../apiTransport';
import { calendarTargetsForSession } from '../calendarTargets';
import '../byteCodec';
import type { HostModules } from '../compositionLoader';

/* oxlint-disable typescript/no-require-imports -- Metro needs literal requires to bundle every host module. */
const modules: Record<string, unknown> = {
  react: require('react'),
  'react/jsx-runtime': require('react/jsx-runtime'),
  'react/jsx-dev-runtime': require('react/jsx-dev-runtime'),
  'react-native': require('react-native'),
  'react-native-unistyles': require('react-native-unistyles'),
  '@tanstack/store': require('@tanstack/store'),
  effect: require('effect'),
  // Share the host's ESM API and ownership bindings, not the package's separate CJS instance.
  '@agimon-ai/po-core/native': nativeCore,
  '@agimon-ai/po-native-components': require('@agimon-ai/po-native-components'),
  '@agimon-ai/po-native-components/shell': require('@agimon-ai/po-native-components/shell'),
  '@agimon-ai/po-native-dashboard': require('@agimon-ai/po-native-dashboard'),
  '@gorhom/bottom-sheet': require('@gorhom/bottom-sheet'),
  'expo-symbols': require('expo-symbols'),
  'expo-haptics': require('expo-haptics'),
  'expo-clipboard': require('expo-clipboard'),
  '@expo/vector-icons/MaterialIcons': require('@expo/vector-icons/MaterialIcons'),
  '@shopify/flash-list': require('@shopify/flash-list'),
  '@react-native-segmented-control/segmented-control': require('@react-native-segmented-control/segmented-control'),
  'react-native-safe-area-context': require('react-native-safe-area-context'),
  'react-native-unistyles/components/native/ActivityIndicator': require('react-native-unistyles/components/native/ActivityIndicator'),
  'react-native-unistyles/components/native/Animated': require('react-native-unistyles/components/native/Animated'),
  'react-native-unistyles/components/native/FlatList': require('react-native-unistyles/components/native/FlatList'),
  'react-native-unistyles/components/native/Image': require('react-native-unistyles/components/native/Image'),
  'react-native-unistyles/components/native/ImageBackground': require('react-native-unistyles/components/native/ImageBackground'),
  'react-native-unistyles/components/native/KeyboardAvoidingView': require('react-native-unistyles/components/native/KeyboardAvoidingView'),
  'react-native-unistyles/components/native/NativeText': require('react-native-unistyles/components/native/NativeText'),
  'react-native-unistyles/components/native/NativeView': require('react-native-unistyles/components/native/NativeView'),
  'react-native-unistyles/components/native/Pressable': require('react-native-unistyles/components/native/Pressable'),
  'react-native-unistyles/components/native/RefreshControl': require('react-native-unistyles/components/native/RefreshControl'),
  'react-native-unistyles/components/native/SafeAreaView': require('react-native-unistyles/components/native/SafeAreaView'),
  'react-native-unistyles/components/native/ScrollView': require('react-native-unistyles/components/native/ScrollView'),
  'react-native-unistyles/components/native/SectionList': require('react-native-unistyles/components/native/SectionList'),
  'react-native-unistyles/components/native/Switch': require('react-native-unistyles/components/native/Switch'),
  'react-native-unistyles/components/native/Text': require('react-native-unistyles/components/native/Text'),
  'react-native-unistyles/components/native/TextInput': require('react-native-unistyles/components/native/TextInput'),
  'react-native-unistyles/components/native/TouchableHighlight': require('react-native-unistyles/components/native/TouchableHighlight'),
  'react-native-unistyles/components/native/TouchableOpacity': require('react-native-unistyles/components/native/TouchableOpacity'),
  'react-native-unistyles/components/native/View': require('react-native-unistyles/components/native/View'),
  'react-native-unistyles/components/native/VirtualizedList': require('react-native-unistyles/components/native/VirtualizedList'),
};
/* oxlint-enable typescript/no-require-imports */

/** Throws unless the map keys are exactly the shared host module list (S13). */
export function assertHostModuleKeys(
  keys: readonly string[],
  expected: readonly string[] = nativeCore.NATIVE_HOST_MODULE_IDS,
): void {
  const actual = [...keys].sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`Host module map does not match NATIVE_HOST_MODULE_IDS: ${actual.join(', ')}`);
  }
}

assertHostModuleKeys(Object.keys(modules));

/** The frozen, prototype-free module map compositions may require. Nothing else resolves. */
export const hostModules: HostModules = Object.freeze(
  Object.assign(Object.create(null) as Record<string, unknown>, modules),
);

const hostMaps = new Map<string, Map<string, HostModules>>();
/** Who owns each paired computer, as its pairing record says; undefined for an unlinked computer. */
const hostOwners = new Map<string, { issuer: string; subject: string } | undefined>();

/** Each paired computer's display name, so a shared Home queue can say which computer asked. */
const hostLabels = new Map<string, string>();

export function forgetHostModules(hostId: string): void {
  hostMaps.delete(hostId);
  hostOwners.delete(hostId);
  hostLabels.delete(hostId);
}

export function noteHostOwner(
  hostId: string,
  person: { issuer: string; subject: string } | undefined,
  hostLabel?: string,
): void {
  hostOwners.set(hostId, person);
  if (hostLabel) hostLabels.set(hostId, hostLabel);
  else hostLabels.delete(hostId);
}

/**
 * Space's owner rule (computersOfOwner): linked computers group by person; unlinked ones join the
 * phone's one account, or each other when the phone holds several.
 */
export function hostOwnerKey(hostId: string): string {
  const person = hostOwners.get(hostId);
  if (person) return JSON.stringify(person);
  const people = new Set([...hostOwners.values()].flatMap((entry) => (entry ? [JSON.stringify(entry)] : [])));
  return people.size === 1 ? [...people][0]! : 'unlinked';
}

/**
 * Hub method access to every computer with the same owner as `hostId`, itself included, so one Home card
 * can gather and answer that person's requests. Another person's computer is never offered.
 */
function ownComputerRuntimes(hostId: string) {
  const owner = hostOwnerKey(hostId);
  return [...hostOwners.keys()]
    .filter((id) => hostOwnerKey(id) === owner)
    .map((id) => ({
      hostId: id,
      ...(hostLabels.has(id) ? { hostLabel: hostLabels.get(id) } : {}),
      runtime: {
        // Checked again per call: a computer linked to someone else since this list was read is refused.
        invokeServerMethod: (...args: Parameters<WebPluginRuntime['invokeServerMethod']>) =>
          hostOwnerKey(id) === hostOwnerKey(hostId)
            ? hubTransportForHost(id).invokeServerMethod(...args)
            : Promise.reject(new Error('This computer belongs to another person.')),
        requestWithStepUp: (input: string, init?: RequestInit) =>
          hostOwnerKey(id) === hostOwnerKey(hostId)
            ? apiTransportForHost(id)(input, init)
            : Promise.reject(new Error('This computer belongs to another person.')),
        onHubConnected: (listener: () => void) => hubTransportForHost(id).onHubConnected(listener),
        qualifySessionId: (sessionId: string) => qualifyHostId(id, localHostId(id, sessionId)),
        localSessionId: (sessionId: string) => localHostId(id, sessionId),
      },
    }));
}

/**
 * Override only what is per host: the request capability, so evaluated plugins cannot follow another
 * host's focus, and global revision topics, which this host's socket stores under its id.
 */
export function hostModulesForHost(hostId: string, signerPublicKey: string): HostModules {
  let signers = hostMaps.get(hostId);
  if (!signers) hostMaps.set(hostId, (signers = new Map()));
  const cached = signers.get(signerPublicKey);
  if (cached) return cached;
  const scoped = Object.freeze(
    Object.assign(Object.create(null) as Record<string, unknown>, modules, {
      '@agimon-ai/po-core/native': {
        ...nativeCore,
        nativeApiTransport: apiTransportForHost(hostId),
        transportForHost,
        calendarTargetsForSession,
        hostRevisionTopic: (name: string, host: string = hostId) => nativeCore.hostRevisionTopic(name, host),
        // Read at call time: the owner list changes as computers pair, link and leave.
        ownComputerRuntimes: () => ownComputerRuntimes(hostId),
      },
    }),
  );
  signers.set(signerPublicKey, scoped);
  return scoped;
}
