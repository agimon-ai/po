import { requireCurrentModeVocabulary, requireCurrentScope } from '../services/scopeInput';
import type {
  ActivityGroupFile,
  ChannelFile,
  ContextActionFile,
  DockFaceFile,
  FillFile,
  LeaderBindingFile,
  ModeFile,
  NativeTemplateFile,
  OnboardingFile,
  PaletteCommandFile,
  SelectionAxisFile,
  SettingsPanelFile,
  SettingsSectionFile,
  SlotFile,
  TabFile,
  LocaleFile,
  ThemeFile,
  ToolRendererFile,
  UserMessageActionFile,
  WebTemplateFile,
} from '../web/types/extensionFile';
import type {
  FileLinkSource,
  RepositorySettingsPanelContribution,
  SessionChannelContribution,
  SlotDeclaration,
  WebPluginContributions,
  WebPluginDefinition,
} from '../web/types/webPlugin';

/** Identity helper so plugin modules get checked literals without a type annotation. */
export function defineWebPlugin(plugin: WebPluginDefinition): WebPluginDefinition {
  if (Object.hasOwn(plugin, 'global')) requireCurrentScope('global');
  requireCurrentModeVocabulary(plugin, `Web plugin '${plugin.id}'`);
  return plugin;
}

/**
 * The one audited erasure from Payload to unknown. Channels are stored
 * untyped in the host registry; the payload type lives entirely inside the
 * plugin, behind its own parse gate.
 */
export function defineSessionChannel<Payload>(
  channel: SessionChannelContribution<Payload>,
): SessionChannelContribution {
  return channel as SessionChannelContribution;
}

/**
 * Identity helper for a typed slot handle: the owner keeps the
 * SlotDeclaration<Data> to read its fills back through slotData, and the
 * plugin's `slots` array holds it erased. No cast is needed because Data only
 * appears in the parse gate's return position.
 */
export function defineSlot<Data>(slot: SlotDeclaration<Data>): SlotDeclaration<Data> {
  return slot;
}

/**
 * Identity helpers for folder-routed frontend files, one per surface.
 *
 * Each returns its argument unchanged. The value is the position they check
 * and the inference they supply, which is otherwise absent: a routed file's
 * default export reaches a contribution array through a generated entry that
 * types it as unknown.
 */

/** `tool/<name>.tsx`. The filename names the tool this renders. */
export function defineToolRenderer(file: ToolRendererFile): ToolRendererFile {
  return file;
}

/** `command/<name>.tsx`. */
export function definePaletteCommand(file: PaletteCommandFile): PaletteCommandFile {
  return file;
}

/** `tab/<Name>.tsx`. */
export function defineTab(file: TabFile): TabFile {
  return file;
}

/** `template/<name>.web.ts`. Declares a selectable browser layout. */
export function defineWebTemplate(file: WebTemplateFile): WebTemplateFile {
  return file;
}
/** `template/<name>.native.ts`. Declares a selectable phone layout. */
export function defineNativeTemplate(file: NativeTemplateFile): NativeTemplateFile {
  return file;
}
/** `dock/<Name>.tsx`. */
export function defineDockFace(file: DockFaceFile): DockFaceFile {
  return file;
}

/** `setting/<name>.tsx` declaring fields the host renders. */
export function defineSettingsSection(file: SettingsSectionFile): SettingsSectionFile {
  return file;
}

/** `setting/<name>.tsx` drawing its own page. */
export function defineSettingsPanel(file: SettingsPanelFile): SettingsPanelFile {
  return file;
}

/** `slot/<name>.ts`. The slot is namespaced as `<pluginId>.<name>`. */
export function defineSlotFile<Data = unknown>(file: SlotFile<Data>): SlotFile<Data> {
  return file;
}

/** `fill/<Name>.<target>.tsx`. */
export function defineFill(file: FillFile): FillFile {
  return file;
}

/** `action/<name>.ts` for a context item kind. */
export function defineContextAction(file: ContextActionFile): ContextActionFile {
  return file;
}

/** `action/<name>.ts` for a user timeline message. */
export function defineUserMessageAction(file: UserMessageActionFile): UserMessageActionFile {
  return file;
}

/** `theme/<name>.web.ts`, host scope only. The filename names the theme. */
export function defineTheme(file: ThemeFile): ThemeFile {
  return file;
}

/** `locale/<tag>.web.ts`, host scope only. The filename names the language, such as `zh-CN`. */
export function defineLocale(file: LocaleFile): LocaleFile {
  return file;
}

/** `mode/<name>/mode.ts`. */
export function defineModeFile(file: ModeFile): ModeFile {
  return file;
}

/** `activity-group/<name>.ts`. The filename names the group and its slot. */
export function defineActivityGroup(file: ActivityGroupFile): ActivityGroupFile {
  return file;
}

/** `leader/<name>.ts`. */
export function defineLeaderBinding(file: LeaderBindingFile): LeaderBindingFile {
  return file;
}

/** `channel/<frameType>.ts`. */
export function defineChannelFile<Payload = unknown>(file: ChannelFile<Payload>): ChannelFile<Payload> {
  return file;
}

/** `provider/<name>.native.tsx` or `.web.tsx`, host scope only. */
export function defineHostProvider(
  provider: NonNullable<NonNullable<WebPluginDefinition['host']>['provider']>,
): NonNullable<NonNullable<WebPluginDefinition['host']>['provider']> {
  return provider;
}

/** `file-links/<name>.ts`. Declares the scope's singleton file-link source. */
export function defineFileLinks(file: FileLinkSource): FileLinkSource {
  return file;
}

/** `repository-settings-panel/<name>.tsx`. Declares the workspace settings panel. */
export function defineRepositorySettingsPanel(
  file: RepositorySettingsPanelContribution,
): RepositorySettingsPanelContribution {
  return file;
}

/** `selection-axis/<name>.ts`. */
export function defineSelectionAxis(file: SelectionAxisFile): SelectionAxisFile {
  return file;
}

/** `lifecycle/start.ts`. Declares the frontend start lifecycle. */
export function defineWebLifecycle(
  file: NonNullable<WebPluginContributions['start']>,
): NonNullable<WebPluginContributions['start']> {
  return file;
}

/** `onboarding/<name>.web.tsx` or `.native.tsx`. */
export function defineOnboarding(file: OnboardingFile): OnboardingFile {
  return file;
}
