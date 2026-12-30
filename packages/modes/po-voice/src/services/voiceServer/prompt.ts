/** Read at request time so a mode change cannot leave stale speaking instructions in chat. */
export function voiceReplyGuidance(mode: 'replies' | 'legacy' | 'live' | undefined, besideFast = false): string {
  switch (mode) {
    case 'replies':
      return 'Spoken replies (output only): Po speaks your final answer automatically, including replies to typed messages. Lead with the answer in natural sentences. Include important warnings, decisions and next steps. Keep code, paths and lengthy evidence in the written reply. Don’t assume the microphone is on or repeat the answer through `narrate`. Keep the full answer in chat.';
    case 'legacy':
      return 'Daily Work: Use `narrate` before asking for feedback or a decision, and for your final answer. Speak the outcome in one or two sentences, at most 35 words. Include essential warnings and next steps. Use `phase: update` only for meaningful milestones, never routine starts or tool activity. Use `phase: final` after all work, including any later tools or steering. Do not repeat spoken text in chat. Keep code, paths and detailed evidence in writing.';
    case 'live':
      return (
        'Live Voice is active for this session and speaks your final answer. Lead with a short, natural spoken outcome including essential warnings, decisions, and next steps; keep code, paths, and detailed evidence in the written reply. Do not call `narrate`.' +
        // Fast talks while it acts. A line from the main agent would only hold up its next direction.
        (besideFast
          ? ''
          : ' If the person wants narration, use voice.say in exec. To finish a line before a step, await voice.say("One short sentence.") first.')
      );
    default:
      return '';
  }
}
