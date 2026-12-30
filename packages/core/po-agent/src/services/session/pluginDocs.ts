import type { JsonValue } from '@agimon-ai/po-contract/json';

import { PluginDocKindError } from '../../dataTypes/pluginDocErrors';
import { defineDoc, defineDocFamily } from './documents';
import type {
  CommonDocDefinition,
  ConversationDocFamilyToken,
  ConversationDocToken,
  DocDefinition,
  DocFamilyDefinition,
  DocFamilyToken,
  DocToken,
  JsonObject,
  LatestConversationSemantics,
  RewindableConversationDocFamilyToken,
  RewindableConversationDocToken,
  RewindableConversationSemantics,
  SessionDocFamilyToken,
  SessionDocToken,
  TaskDocFamilyToken,
  TaskDocToken,
} from './types';

/**
 * Who defines a plugin document. `owner` is the plugin's package name (`@agimon-ai/po-task`) or its bare kind prefix
 * (`po-task`); every kind must start with that prefix and a dot. `po.*` kinds belong to Po core and need `core: true`.
 */
export type PluginDocOwner = {
  readonly owner: string;
  readonly core?: true;
};

const SEGMENT = '[a-z][a-z0-9-]*';
const PREFIX = new RegExp(`^${SEGMENT}$`);
const NAME = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})*$`);

/** The kind prefix of a plugin package: its name without the npm scope. */
export function pluginDocPrefix(owner: string): string {
  const prefix = owner.startsWith('@') ? owner.slice(owner.indexOf('/') + 1) : owner;
  if (!PREFIX.test(prefix)) {
    throw new PluginDocKindError({ message: `Plugin owner "${owner}" is not a valid kind prefix`, kind: '', owner });
  }
  return prefix;
}

/** Check a plugin document kind against its owner; returns the kind. */
export function checkPluginDocKind(kind: string, owner: PluginDocOwner): string {
  const fail = (message: string) => new PluginDocKindError({ message, kind, owner: owner.owner });
  if (kind.startsWith('po.')) {
    if (owner.core !== true)
      throw fail(`Document kind "${kind}" is reserved for Po core; plugins use their own prefix`);
    if (!NAME.test(kind.slice(3))) throw fail(`Document kind "${kind}" must be po.<name>[.<name>]`);
    return kind;
  }
  const prefix = pluginDocPrefix(owner.owner);
  if (!kind.startsWith(`${prefix}.`) || !NAME.test(kind.slice(prefix.length + 1))) {
    throw fail(`Document kind "${kind}" must be ${prefix}.<name>[.<name>]: lowercase, dot-separated`);
  }
  return kind;
}

const split = <D extends PluginDocOwner & { readonly kind: string }>(definition: D) => {
  const { owner, core, ...rest } = definition;
  checkPluginDocKind(definition.kind, core === true ? { owner, core } : { owner });
  return rest;
};

type FamilyInput<T extends JsonObject, I extends JsonValue> = Omit<CommonDocDefinition<T>, 'initial'> & {
  readonly family: true;
  initial(seed: I): T;
};

/** Define a plugin's Session-scoped singleton document with a `<pkg-prefix>.` kind. */
export function definePluginDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & { readonly scope: 'session' } & PluginDocOwner,
): SessionDocToken<T>;
/** Define a plugin's latest-only conversation singleton document. */
export function definePluginDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & LatestConversationSemantics & PluginDocOwner,
): ConversationDocToken<T>;
/** Define a plugin's rewindable conversation singleton document. */
export function definePluginDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & RewindableConversationSemantics & PluginDocOwner,
): RewindableConversationDocToken<T>;
/** Define a plugin's task-scoped singleton document. */
export function definePluginDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & { readonly scope: 'task' } & PluginDocOwner,
): TaskDocToken<T>;
export function definePluginDoc<T extends JsonObject>(
  definition: DocDefinition<T> & PluginDocOwner,
): DocToken<T, DocDefinition<T>> {
  return (defineDoc as (definition: DocDefinition<T>) => DocToken<T, DocDefinition<T>>)(
    split(definition) as DocDefinition<T>,
  );
}

/** Define a plugin's Session-scoped document family with a `<pkg-prefix>.` kind. */
export function definePluginDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: FamilyInput<T, I> & { readonly scope: 'session' } & PluginDocOwner,
): SessionDocFamilyToken<T, I>;
/** Define a plugin's latest-only conversation document family. */
export function definePluginDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: FamilyInput<T, I> & LatestConversationSemantics & PluginDocOwner,
): ConversationDocFamilyToken<T, I>;
/** Define a plugin's rewindable conversation document family. */
export function definePluginDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: FamilyInput<T, I> & RewindableConversationSemantics & PluginDocOwner,
): RewindableConversationDocFamilyToken<T, I>;
/** Define a plugin's task-scoped document family. */
export function definePluginDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: FamilyInput<T, I> & { readonly scope: 'task' } & PluginDocOwner,
): TaskDocFamilyToken<T, I>;
export function definePluginDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: DocFamilyDefinition<T, I> & PluginDocOwner,
): DocFamilyToken<T, I, DocFamilyDefinition<T, I>> {
  return (
    defineDocFamily as (definition: DocFamilyDefinition<T, I>) => DocFamilyToken<T, I, DocFamilyDefinition<T, I>>
  )(split(definition) as DocFamilyDefinition<T, I>);
}
