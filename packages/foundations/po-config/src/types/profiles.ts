export interface PersonaIdentity {
  name?: string;
  icon?: string;
  /** What the persona does, shown under its name in pickers. */
  role?: string;
  /** Display-only address the persona or its profile source declares, such as a mailbox. Never a secret. */
  contact?: string;
}

export interface PersonaVoiceOverride {
  /** Engine voice id, e.g. a macOS `say` voice name. */
  voice?: string;
  /** Words per minute. */
  rate?: number;
}

export interface PersonaFrontMatter {
  /** Display name shown instead of the profile's directory name. */
  name?: string;
  /** Icon path, relative to the persona directory. */
  icon?: string;
  /** One line on what the persona does, shown under its name in pickers. */
  role?: string;
  /** Display-only address, such as a mailbox. Grants no access and is never a secret. */
  contact?: string;
  /** Narrowly scoped TTS override; the engine itself stays global. */
  voice?: PersonaVoiceOverride;
}

export interface PersonaDocument {
  frontMatter?: PersonaFrontMatter;
  /** The persona text with a recognised block removed, otherwise the input unchanged. */
  body: string;
}

/** Content metadata for a canonical Po profile, surfaced on ProfileRuntimeSnapshot.settings. */
export interface ProfileContent {
  gender?: string;
  channels?: string[];
  videoVoice?: string;
}

/** One non-secret external provider link written only by Po core. */
export interface ProfileExternalLink {
  externalId: string;
  organizationId?: string;
  url?: string;
  linkedAt: string;
}
