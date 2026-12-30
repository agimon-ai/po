import type { LocaleContribution } from '../../schemas/locale';
import type { NativeTemplateContribution } from './nativeTemplate';
import type { WebTemplateContribution } from './template';
import type {
  ActivityGroupContribution,
  ContextActionContribution,
  DockFaceContribution,
  LeaderBindingContribution,
  ModeContribution,
  OnboardingContribution,
  PaletteCommandContribution,
  SelectionAxisContribution,
  SessionChannelContribution,
  SettingsPanelContribution,
  SettingsSectionContribution,
  SlotDeclaration,
  SlotFillContribution,
  TabContribution,
  ThemeContribution,
  ToolRendererContribution,
  UserMessageActionContribution,
} from './webPlugin';

/**
 * What a folder-routed frontend file may export, per surface.
 *
 * The path-derived keys are optional rather than absent, because the
 * generated entry spreads the authored value over the derived identity: a file
 * that states its own id keeps it. See docs/architecture.md#extensions for the
 * folder-routing overview.
 *
 * There is no factory form here. The cockpit builds its plugin definition as
 * data and starts it separately, so a frontend contribution has no mount
 * context to receive.
 */

/** The host contract with the keys a path derives made optional. */
export type PathSupplied<TContribution, TKeys extends keyof TContribution> = Omit<TContribution, TKeys> &
  Partial<Pick<TContribution, TKeys>>;

/** `tool/<name>.tsx`. The filename names the tool this renders, in snake case. */
export type ToolRendererFile = PathSupplied<ToolRendererContribution, 'tools'>;

/** `command/<name>.tsx`. The filename becomes the palette command id, in kebab case. */
export type PaletteCommandFile = PathSupplied<PaletteCommandContribution, 'id'>;

/** `tab/<Name>.tsx`. The filename becomes the tab id, in kebab case. */
export type TabFile = PathSupplied<TabContribution, 'id'>;

/** `template/<name>.web.ts`. The filename becomes the stable template id. */
export type WebTemplateFile = PathSupplied<WebTemplateContribution, 'id'>;
/** `template/<name>.native.ts`. The filename becomes the stable template id. */
export type NativeTemplateFile = PathSupplied<NativeTemplateContribution, 'id'>;
/** `dock/<Name>.tsx`. The filename becomes the dock face id, in kebab case. */
export type DockFaceFile = PathSupplied<DockFaceContribution, 'id'>;

/** `setting/<name>.tsx` exporting fields. The filename becomes the section id. */
export type SettingsSectionFile = PathSupplied<SettingsSectionContribution, 'id'>;

/** `setting/<name>.tsx` exporting a component. The filename becomes the panel id. */
export type SettingsPanelFile = PathSupplied<SettingsPanelContribution, 'id'>;

/** `slot/<name>.ts`. The slot is namespaced as `<pluginId>.<name>`. */
export type SlotFile<TData = unknown> = PathSupplied<SlotDeclaration<TData>, 'slot'>;

/** `fill/<Name>.<target>.tsx`. The target is the slot; the name becomes the fill id. */
export type FillFile = PathSupplied<SlotFillContribution, 'slot' | 'id'>;

/** `action/<name>.ts` offering an action for a context item kind. */
export type ContextActionFile = PathSupplied<ContextActionContribution, 'id'>;

/** `action/<name>.ts` offering an action on a user timeline message. */
export type UserMessageActionFile = PathSupplied<UserMessageActionContribution, 'id'>;

/** `activity-group/<name>.ts`. The filename is the group name and its slot. */
export type ActivityGroupFile = PathSupplied<ActivityGroupContribution, 'name'> & { description?: string };

/** `selection-axis/<name>.ts`. The filename becomes the axis name. */
export type SelectionAxisFile = PathSupplied<SelectionAxisContribution, 'name'>;

/**
 * `leader/<name>.ts`. The filename is the binding's local name, namespaced
 * under the plugin id, because the key tree is shared across plugins.
 */
export type LeaderBindingFile = LeaderBindingContribution extends infer Binding
  ? Binding extends { id: string }
    ? Omit<Binding, 'id'> & Partial<Pick<Binding, 'id'>>
    : never
  : never;

/** `mode/<name>/mode.ts`. The gate folder names the mode, in kebab case. */
export type ModeFile = PathSupplied<ModeContribution, 'name'>;

/** `theme/<name>.web.ts` (and `.native.ts` for the phone). The filename names the theme. */
export type ThemeFile = PathSupplied<ThemeContribution, 'name'>;

/** `locale/<tag>.web.ts` (and `.native.ts` for the phone). The filename names the language. */
export type LocaleFile = PathSupplied<LocaleContribution, 'name'>;

/**
 * `channel/<frameType>.ts`. Usually the result of a session store's `channel`,
 * which already names the frame type, so the derived one is only a default.
 */
export type ChannelFile<TPayload = unknown> = PathSupplied<SessionChannelContribution<TPayload>, 'channel'>;

/** `onboarding/<name>.web.tsx` or `.native.tsx`. Activation defaults to before setup. */
export type OnboardingFile = Omit<PathSupplied<OnboardingContribution, 'id'>, 'activation'> &
  Partial<Pick<OnboardingContribution, 'activation'>>;
