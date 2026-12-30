/** Synthetic idle and code-mode request IDs never identify direct transcript entries. */
export const FEEDBACK_TOOL_CALL_ID = /^(?!idle-|codemode-)\S{1,200}$/u;

/** Deadline for an async question, in minutes from when it is saved. */
export const DEFAULT_EXPIRES_MINUTES = 10;
export const MIN_EXPIRES_MINUTES = 1;
export const MAX_EXPIRES_MINUTES = 24 * 60;

/** The last instant a Date can hold. A blocker card carries it because released apps require a deadline. */
export const FEEDBACK_NEVER_EXPIRES = 8_640_000_000_000_000;

/** Delivered terminal records older than this are deleted when the host root starts. */
export const FEEDBACK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Per-string bound on answer fields a client sends; the server also caps free text when it reads them. */
export const MAX_WIRE_TEXT_LENGTH = 8_000;

/** A snapshot page; Home reads the rest with nextOffset. */
export const FEEDBACK_SNAPSHOT_PAGE = 50;

export const FEEDBACK_NAMESPACE = 'feedback';
export const FEEDBACK_WITHDRAW_TOOL_NAME = 'feedback_withdraw';

/** Agent-facing text. `{id}` and `{state}` are filled in by the caller. */
export const FEEDBACK_TEXT = {
  manager:
    'Asked the explicit Org Chart manager (network request {id}). Keep working. The reply is guidance, not owner approval.',
  asked: 'Asked (id {id}). Keep working; the answer arrives as a message. Withdraw it if you answer it yourself.',
  answeredPrefix: 'Feedback {id}:',
  declined:
    'Feedback {id}: The person saw these questions and chose not to answer. Do not ask them again; wait for the person to message you.',
  expired: 'Feedback {id} expired without an answer. Continue with your best judgement.',
  expiredIdle: 'Feedback {id} expired without an answer. This is not approval; wait for the person.',
  idleAnchor: "Po's idle check raised this card about your message {anchor}; you did not ask it.",
  questions: 'Questions: {questions}',
  withdrawn: 'Feedback {id} withdrawn. No answer will arrive.',
  notPending: 'Feedback {id} is no longer pending. Its state is {state}.',
  blockerSent: {
    owner: 'Blocker {id} now waits for the owner.',
    position: 'Blocker {id} now waits for your supervisor in the org chart.',
    waiting: 'Blocker {id} is saved. It is sent once a reviewer can be found.',
  },
  blockerKept: 'It stays open until someone decides. Continue other work; the outcome arrives as a message.',
  blockerUnavailable:
    'Lasting blockers are not available here, so nothing was saved. Tell the person directly what you are blocked on.',
  blockerPaused:
    'New blockers are paused on this host, so nothing was saved. Existing blockers remain open. Tell the person directly what you are blocked on.',
  blockerNotFound: 'Blocker {id} is not one of yours.',
  blockerFinished: 'Blocker {id} is already finished.',
  blockerChanged: 'Blocker {id} changed after you read it. Read it again before you decide.',
  blockerNotAsked: 'Your position is not asked about blocker {id} now. Nothing was recorded.',
  blockerOwnerOnly: 'Only the owner of this host can decide this blocker here.',
  blockerDismiss: 'A blocker cannot be dismissed. Answer or decline it.',
  blockerWithdrawn: 'Blocker {id} withdrawn.',
  blockerOutcome: 'Blocker {id} ("{action}") was {state} by {by}.',
  blockerClosed: 'Blocker {id} ("{action}") closed because its objective ended.',
  blockerNoAuthority: 'This does not authorize the blocked action. Ask for any approval that action needs.',
  notFound: "Feedback {id} is not one of this session's questions.",
} as const;

/** Host environment switch that pauses new blockers while keeping existing ones readable and resolvable. */
export const FEEDBACK_BLOCKERS_DISABLED_ENV = 'PO_FEEDBACK_BLOCKERS_DISABLED';

/** The package's `po/db` namespace: every table and index starts with `feedback_`. */
export const FEEDBACK_DB_OWNER = '@agimon-ai/po-user-feedback';
