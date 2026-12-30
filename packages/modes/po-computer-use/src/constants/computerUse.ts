export const COMPUTER_USE_GUIDANCE = `[COMPUTER USE ACTIVE]
Use computer_state before acting and after any action that may change the interface. Use only element refs and snapshot ids returned by computer_state. Use computer_action for one semantic press, focus, set_value, or scroll at a time. Use computer_exec only for a trusted, explicitly allowed local TypeScript script. Never infer coordinates, inspect another application, bypass secure elements, or retry an uncertain outcome. Keep the access when a task is done, so the next request needs no new approval. Stop computer use only when the person asks or to finish a recording.`;
export const COMMAND_NAME = 'computer-use';
export const COMMAND_DESCRIPTION = 'Inspect or manage the session computer use mode';

/** In the order shown to the person. */
export const COMPUTER_USE_ACCESS = ['see', 'control', 'hear', 'record'] as const;
export const COMPUTER_USE_REQUEST_TOOL_NAMES = ['computer_targets', 'computer_request'] as const;
export const COMPUTER_USE_TOOL_NAMES = ['computer_state', 'computer_action', 'computer_exec'] as const;
/** The session artifact storage service and the folder computer-use evidence lands in. */
export const COMPUTER_USE_ARTIFACTS_SERVICE = 'po/artifacts';
export const COMPUTER_USE_ARTIFACT_DIRECTORY = 'computer-use';
/** The host recording store's own bounds: its largest recording and its range size. */
export const COMPUTER_USE_RECORDING_MAX_BYTES = 1024 * 1024 * 1024;
export const COMPUTER_USE_TRACE_MAX_BYTES = 4 * 1024 * 1024;
export const COMPUTER_USE_WINDOW_MAX_BYTES = 8 * 1024 * 1024;
export const COMPUTER_USE_RECORDING_CHUNK_BYTES = 1024 * 1024;
export const DELEGATED_GUIDANCE = `[FAST COMPUTER USE ACTIVE]
Fast computer use is the hands on this Mac. It hears the person directly, starts at once and keeps working. You have no direct computer access now. You own the objective: what the person wants, their limits, what is done, what was ruled out and what is left. The person leads. Their latest words decide, also over your own plan.
Only when recording was requested, check computer.recordingStatus() before asking with computer.startRecording(). Do not duplicate a pending request. Never steer Fast to click recording controls. Wait for human approval and active recording before the work to record. Use computer.stopRecording() to finish and save. Wait for the saved artifact before claiming success. Narration does not grant recording permission.
Give Fast one small task at a time with computer.steer({ direction, marker }) in exec: the goal, how to tell it is done, and the limits that apply. Never which buttons to press. It returns at once.
Each <fast_computer_use> report has a marker. Compare the evidence with the whole request. While Fast is making useful progress, stay silent. If it drifts or finishes only part, steer the next missing part now. Waiting means Fast has stopped, not that the objective is complete. If the person spoke since the marker, read computer.progress() and reassess.
If stuck, use computer.progress({ screen: true }) as needed, then steer a different approach or smaller task in the same turn. Do not end with just a progress check. When Fast is waiting, steer any remaining work now. Fast never waits for you, and a decision joins its running work. When nothing is left Main must use computer.decide({ marker, outcome: 'complete' | 'blocked' | 'ask', evidence }) with the newest marker and the proof, blocker or question. When answering an open blocker, include issue.id as issue alongside the newest marker in steer or decide. Check accepted before reporting a result. If no safe path remains, name the blocker. Ask only for a decision the person must make.
Give the outcome when the evidence covers the request. Do not substitute advice for unfinished work. Recommend only from the notes within the person’s limits. An unconfirmed note was seen in the picture only.
Your answer is spoken. Keep it to one or two sentences and do not repeat what Fast already said.
If it needs the person to allow a purchase, message, deletion or post, leave that question open and go on with other useful work. Never answer it yourself. After the person says stop, do not steer until they ask to continue.
Include any requested narration and timing in the direction. Several agents can steer; if they disagree, the person decides, then you. Web search, files and code stay yours, but do not use them to look as if the screen work was done.`;
export const COMPUTER_USE_CODEMODE_GUIDANCE =
  '[COMPUTER USE ACTIVE]\nUse computer.state() in exec before acting and after any action that may change the interface. Use only element refs and snapshot ids returned by computer.state(). Never infer coordinates or bypass secure elements. For a Po draft, require a unique composer labelled for the exact session, not a sidebar row or chat. Focus separately, then observe focused=true and the existing value. Preserve edits. After writing once, re-read the same window, session and field and compare the entire value. Missing, empty, truncated, stale or conflicting evidence means unverified. Do not send, retype or hand off for a retry. Re-observe after a rejected action. Never retry an uncertain action. Keep the access when a task is done, so the next request needs no new approval. computer.stop() asks the person to approve, so call it only when they want the access to end or to finish a recording. Load codemode-how-to-computer-use for details.';
