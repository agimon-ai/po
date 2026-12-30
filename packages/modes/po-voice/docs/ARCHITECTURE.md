# Voice architecture

This document describes current source ownership and important implementation gaps. [SPEC.md](SPEC.md) is normative: a source path or passing unit test does not establish compliance with its acceptance criteria.

The package publishes native server, web and native-client entries. There is no standalone Pi extension entry. Generated routes compose server services; the primary agent runs in the session host, while clients own physical capture and playback.

The edge composition in `services/voiceServer/sync.edge.ts` uses `EdgeVoiceCaptureClient` and an injected speech service for transcription and narration, not the Node subprocess and disk spool path. It reports Workers AI readiness and does not support Live.

## Realtime port foundations

Live is a separate opt-in companion, not a replacement primary agent or a Codex app-server wrapper.

The host's `services/globalLiveManager` owns per-device channels. Each channel has a media broker and `GlobalLiveCompanion`; the selected work session attaches through `LiveAgentSession`. The historical `globalLive*` names mean host-managed media, not a `global` server scope. The host service is `po/voice-live`.

`services/realtimeRuntime`, `codexRealtime` and `realtimeProtocol` provide the shared ChatGPT subscription connection and bounded protocol. `LiveVoiceController` and `BrowserRealtimeSession` from `@agimon-ai/po-core/web` coordinate signaling, activation and WebRTC. Credentials remain on the host. Local ASR readiness does not gate Live.

Activation and route changes bind device, session incarnation, activation, generation and transaction identity. Ordinary Live delegations go to the selected main agent. Submission is not completion: correlated result events carry settled output separately. The host can route to admitted paired-host agents, but moving the route does not copy a session or start another coding agent.

The companion receives bounded recent session text and request context as quoted data. Thinking and raw tool results are not spoken context. Oversized results produce an explicit unavailable-result notice, not a clipped answer presented as complete. Persisted admission/publication receipts distinguish retries from new requests; uncertain delivery must not be silently repeated.

Live reserves the media channel and cannot run alongside daily-work capture on that device. Sign-in and mode selection never activate the microphone. Reload and reconnect do not resume transmission. Interruption suppresses local output until explicit reactivation and does not abort agent work.

Browser input transcripts still reach the host but cannot unmute DOM or host-provided playback.

Live may announce pending approvals. Legacy spoken challenge code is not an authorization mechanism for Live Desktop. Approval decisions belong in the app, not in speech or provider output.

Subscription and synthetic roundtrips are narrower evidence than physical speech. Playback, echo safety, latency and duplex usability still need separately approved qualification.

### Live Desktop v11 request path

This path requires all of the following components. Ordinary Live availability, a signed-in account or a rendered consent sheet alone does not establish support.

1. **Provider selection.** `realtimeRuntime` keeps the default Codex route audio-only unless the host qualifies the hybrid path and global `voice.live.screenPlanner` is true. The planner pins `codex-hybrid`, the approved vision model (default `gpt-6.1-terra`) and `chatgpt-oauth`. It rechecks settings before sending. This is not a fallback to a paid Realtime API. Sign-in status comes from the auth reader. Edge does not publish the Live contract.
2. **Local authority.** The host verifies the owner and local Desktop connection. `realtimeMediaBroker` binds `localLoopback` to the registered connection, lease and call. Recheck that binding on use and cancel on loss. Client metadata, a copied device ID, browser or phone audio and relayed proposals or approvals cannot supply this proof. Paired-phone review uses the separate owner approval path.
3. **Admission.** `realtimeDelivery` consumes finished speech once, even when turn IDs differ. `globalLiveCompanion` prioritizes local safety commands and refreshes the lease from status, not a video frame. It checks the selected route and activation before passing a request through `globalLiveManager` to the session's `planLive` endpoint. Admission and the eventual spoken result are separate. Mark the conversation as containing screen content for erasure and log suppression.
4. **Planning.** The session requests a read-only `readScreen` under the vision grant. `realtimeRuntime/planner.ts` sends at most 500 controls and one optional JPEG, not a frame feed. It validates one to three steps against supplied references. Actions require control and an enabled target; typed text must come from the utterance. A question or hand-back must stand alone. Invalid plans hand back, not execute. The [specification](SPEC.md#live-desktop-v11-one-spoken-request) defines consent and fallback rules.
5. **Execution.** Give each step a distinct ID. The session router, impact guard, approval settlement, Computer Use broker and Swift helper enforce the grant independently of model output. Highlight before acting, read again and check the control fingerprint rather than requiring an unchanged window snapshot. Wait for stillness and check for intervening input before recording one action. Check the screen after execution. Only a helper-reported app reply timeout with a confirmed grant and matching sequence can leave access open after an uncertain action. Retire the approval and cancel remaining steps even then.
6. **Direct scrolling.** `liveVoiceController` reports that speech started without passing on the unfinished words, and `globalLiveCompanion` asks the session's `prepareLive` for one early read. Finished words that match `liveSessionRouter/scrollCommand.ts` go to `scrollLive` instead of the planner. The companion ties each command to its speech turn, removes those words from the later provider request, and forgets them when the conversation is cleared. The router serves one request at a time, because the broker does. For steps that need no approval, the broker lends the router the screen it read just before acting; it never leaves the router. A digest-only counter stops a step after two tries without a visible change.
7. **Timing.** The router reports `voice.live.desktop.stage` with a stage name and duration. The telemetry allowlist drops everything else.
8. **Private review.** The start and action records retain generic wording and a digest instead of private details. The owner-only channel supplies the plain-text details until settlement. Screen reads are ephemeral and cleared on seal, takeover, stop or expiry. Recording is a separate permission, not permission to send continuous video to the provider.

**Verification limits.** This describes the gated integration, not a live qualification result. The signed-helper click test, Trial A (look and point) and Trial B (clicks and approval) were not performed in this offline step. Each requires separate approval. Rendered Web and native stories are for inspection, not visual approval or evidence of real Mac input, provider behavior or latency.

## Daily-work execution boundaries

| Owner                                                     | Responsibility                                                                                                   |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `src/extensions/**/(backend)`                             | Scoped roots, APIs, hooks, tools and typed `voice.control` method                                                |
| `services/voiceServer`                                    | Session composition, tool availability, media ownership, main-agent delivery and narration bookkeeping           |
| `services/voiceWorkerAutoCaptureController`               | Activation wrapper, worker/session construction and narration coordination                                       |
| `models/autonomousVoiceMachine.ts`                        | XState capture/playback transitions, identity guards and emitted effects                                         |
| `services/autonomousVoiceSession`                         | Execute effects, apply transcript policy, keep composition text outside machine context, and acknowledge results |
| `services/voiceWorkerClient`, `voiceWorkerSupervisor`     | Typed worker boundary, restart phases and shutdown                                                               |
| `services/voiceWorker`, `voiceWorkerPipeline`             | PCM handling, endpointing, spooling and local ASR                                                                |
| `services/infrastructure`, `whisper`, `silero`            | Host process/audio adapters and local inference                                                                  |
| Frontend lifecycle `_lib` and `types/voiceMediaClient.ts` | Device capture, media transport, optional client VAD/endpointing and playback                                    |

Host-facing code now lives in named service folders, not the old `adapters/*` tree. Not every service is host-neutral: infrastructure and worker services use Node capabilities. Do not infer portability from the `services/` directory name.

For a capable browser, the physical path is:

```mermaid
flowchart LR
  client[Client microphone and activity detection] -->|Original PCM and activity metadata| media[Authenticated media API and lease]
  media --> worker[Host worker: validation, private spool, local ASR]
  worker -->|Bounded transcript candidate| session[Session lifecycle and policy]
  session --> agent[Main agent]
  agent -->|Narration| media
  media --> playback[Client playback]
```

Clients without activity/orchestration capabilities use host fallback processing. Local FFmpeg and `say` infrastructure remains available, but is not a separate published Pi entry. Manual dictation uses `VoiceWorkerSessionController` and does not activate the autonomous lifecycle or narration tools.

The worker control protocol contains bounded JSON control/transcript data, not raw audio buffers. The separate authenticated media transport does carry microphone PCM. Conflating these boundaries produces false privacy claims.

## One autonomous turn

1. Confirm valid current-generation PCM before reporting listening.
2. Detect speech and wait for the configured endpoint. The default 3,000 ms includes VAD trailing silence rather than adding it.
3. Freeze one capture revision. A soft endpoint remains revocable by fresh confirmed speech until drain commits.
4. Transcribe the exact frozen WAV. The deadline defaults to 120 seconds. Nonzero empty input can receive one normalized retry within that deadline; digital silence is discarded.
5. Admit the transcript and apply deterministic control/composition policy. Optional context-grounded correction must fall back unchanged when unavailable or unsafe.
6. Submit nonblank text once, then acknowledge the exact revision and committed/discarded outcome.
7. Start one new capture unless stopping, or enter a visible terminal state.

`services/turnTranscriber` owns the ASR deadline. `services/voiceDelivery` reports synchronous submission acceptance, not a downstream agent receipt. The server submits queued composed prompts via `admitPrompt` with `followUp`; other daily-work prompts use `interrupt`. A failed synchronous submission must not silently clear its draft.

Composition text lives outside XState context and is limited to 32,768 characters. Worker restart and idle rotation preserve it within the activation; deactivation, reload and shutdown clear it.

## Lifecycle and recovery

The machine has `off`, `enabling`, parallel `active`, `stopping` and `failed` states. Active capture progresses through readiness, speech, finalization, transcription, policy, delivery, acknowledgement and next-turn creation. Playback independently tracks `silent`, `playing` and `echoTail`. The full required graph is in SPEC section 3, not duplicated here.

Session/capture/turn identity, positive frozen revision, acknowledgement outcome and playback generation fence stale events. Mute cancels capture while keeping playback independent. Graceful stop may finish already-confirmed speech but forbids a next capture; hard stop must not deliver a new turn. The graceful deadline is 20 seconds.

Worker restart replays only its owned phase: resume an unfrozen capture with a gap, reuse a frozen WAV, do nothing after observing a candidate, or replay an exact pending acknowledgement. Persisted manifests and acknowledgement tombstones protect that decision. Conflicting outcomes or stale revisions cannot remove a spool.

The pipeline serializes capture terminal operations and shutdown. It aborts ASR and capture, suppresses late publications, then closes the port. Parent shutdown waits a bounded interval before forced termination. This does not promise recovery after every crash or permission/storage failure.

Browser media ownership is page-global rather than tied to the focused session route. Route remounts do not stop another owning session's microphone. Ownership removal and page teardown release resources; narration still belongs to the exact active session and cannot borrow another session's controller.

## Discovery without capture

Find `help-how-to-voice` with `brain.skills({ name: "help-how-to-voice" })`, open the guide, then use `voice_status({})` for a read-only snapshot. It reports the active mode, authorized device IDs, Live support and the recovery guide. It does not grant device access or issue a catalog token. An empty device list is not a fallback to the first connected device. Edge hosts do not support Live. Live support does not imply a Desktop grant. For the separate Computer Use boundary, see `codemode-how-to-computer-use`.

## Transfer boundaries

A selection is not a commit. A transfer identifies the source, target session and device, mode, transfer ID and deadline. Progress belongs to the verified connection. Web navigation follows a committed owner, not a provisional rebind. Native callbacks must still match the active session and generations before releasing capture.

Daily Work waits up to 90 seconds for narration to settle. Moving immediately skips the wait without aborting tools. Live holds at most 16 requests and 64 KiB under one 10-second deadline. A failed Live move can return to the source only while it is safe to do so; otherwise Live stops.

## Voice request status

A receipt confirms admission, not placement or completion. The session tracks the current request and clears its waiting state on matching placement or settlement. Only an authoritative tool wait, queued input, held transfer or pending approval supplies a display state. These states do not grant authority or change delivery.

The `voice_receipt` channel targets the registered connection rather than broadcasting session status. Web and native receive only the state, registration generation and revision. They reject older updates, including updates preceding a clear, and hide disconnected media. The server keeps identifiers, prompts and routing proof off this display channel.

For ordinary typed sends, the inbox or held queue records admission atomically. A missing acknowledgement permits a read-only receipt lookup, never an automatic resend. Only the original actor and playback lease can interrupt that local reply. Drafts, commands, explicit queues, room arbitration and outbox delivery are separate paths.

## Spoken approval boundary

An approval readback travels alone. It must match the active connection, activation, approval ID, revision and host-issued correlation ID. A provider turn ending is not proof of playback. Without exact, uninterrupted completion, approval stays in the app. The 30-second spoken answer window starts at verified completion and ends even if no more events arrive. A visible hint is never authority to accept a decision.

## What Live knows about the work

Live listens, reads and speaks at the same time. Fast computer use streams its work to Live as short tags from `services/liveTags`, one for each event, at the moment it happens. Po delays none of them and repeats none.

- `<screen window step did>` says what is on the screen now. It goes out as `commentary`, so it asks for no words. Live knows the plan, so it often begins the line of a step as soon as it sees the page. The tag must not carry that line: Live then says it on a page that is only on the way.
- `<cue step page say>` is a line of the plan that Live has not begun yet. It goes out as `speakable` once Fast has confirmed the page of that step, or at once when it comes before the first step of the screen. After 15 seconds without a word, a plan without lines gets a cue that says where the work is. New steps keep that pace, and without them each silence may last twice as long. `ask` holds a question for the person. Without `say` the words are up to Live.
- `<work state>` says how the work itself stands.

Text from a screen or a model is escaped, so it cannot close a tag or add one. Inviting Live to speak on every page makes it talk without a pause and drop its lines, so only a cue does.

Live answers every message with something. With nothing to say, it often delegates the last request of the person again one or two seconds later. Rules in the instructions reduce this but do not end it. Po recognizes such a request, tells Fast that the person still waits, and gives no answer, because an answer makes Live send it once more.

Live reads its input in order. The shared context (goal, plan, recent messages) is long and goes out in pieces, so it is sent again only when it changes. Nothing that changes with a step may stand in it. When the provider refuses a message with `too_many_pending_appends`, the call goes on and the newest context follows two seconds later.

## Narration and interruption

`services/narration` coordinates priority and physical settlement. `services/narrationPlayback` gates new playback from confirmed user speech through delivery, queues requests, and compacts several deferred requests into one bounded utterance using the configured model. Compaction failure has a deterministic fallback. This gate does not interrupt speech already playing.

Daily Work separates an attempted narration from a completed final. An attempt suppresses automatic fallback, even if invalid. A final covers only the current work: new input, other tools or uncovered conclusions require a fresh final before automatic transfer. The spoken outcome is at most 35 words; evidence stays in writing.

The media client selects streaming or buffered playback before starting. With streaming, the browser schedules ordered PCM as it arrives and aligns the echo reference to that schedule. Sealing ends input, not playback: completion also requires the last scheduled audio to finish. Failure or cancellation never restarts the utterance.

Ordinary playback and the 800 ms echo tail remain excluded from the user spool. A bounded two-second overlap ring can be inspected for intentional address, an exact stop command, or a narrower trusted natural-speech route. Only the machine authorizes promotion into the user turn.

Natural interruption requires exact streamed PCM, browser-local echo discrimination, at least 300 ms trusted residual Silero speech and the semantic guards in SPEC section 10. The client uploads original microphone bytes; reference/residual audio and acoustic scores do not cross the media boundary, only bounded trusted duration. Browser SpeechSynthesis, uncertain alignment, missing reference or failed Silero retain intentional-address/exact-stop behavior.

Thresholds are provisional until physical speaker-to-microphone qualification passes. A synthetic echo test is not reliable full-duplex evidence.

## Known divergences

These source observations do not relax the specification:

- `ACTIVITY_OBSERVED` and `SPEECH_ENDED` remain declared machine events without producers/handlers. The autonomous session does not consume worker `activity` or `recovered` events, so the documented responsiveness and unrelated-spool recovery requirements are not established by that path.
- `models/autonomousVoiceUi.ts` projects starting/sending to `processing`, error/stopping to `draining`, and composition into status text. That differs from SPEC section 4.12's required named UI states. Its `confirming` branch is unreachable at the current call site, which passes `confirmationPending: false`.
- The machine emits explicit effects rather than using invoked actors. Cancellation is implemented manually in the session; the mere existence of state transitions does not prove every cancellation requirement.
- Native `voiceServer` constructs the correction service but does not supply the optional question/task `commandContext` callback to `VoiceWorkerAutoCaptureController`. The normative bounded-context repair requirement is not evidence that native sessions currently project that context.

Relevant owners are `services/voiceServer/index.ts`, `services/autonomousVoiceSession/index.ts`, `models/autonomousVoiceMachine.ts`, `models/autonomousVoiceUi.ts` and `services/voiceWorkerPipeline/index.ts`. Consult them and the regression tests when assessing a gap. This documentation review did not perform real-system qualification.
