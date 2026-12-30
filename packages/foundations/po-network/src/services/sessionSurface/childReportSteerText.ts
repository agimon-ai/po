/** The text a child gets when it idles without telling its parent how the work ended. */
export function childReportSteerText(parentSessionId: string): string {
  return [
    'Your parent session is waiting for the result of this work and has not heard from you.',
    'If work remains, finish it first. Then report once, in code mode:',
    `network.send({ to: '${parentSessionId}', terminal: true, outcome: 'done' | 'blocked' | 'failed', text: '<result, or the exact blocker and what you need>' })`,
  ].join('\n');
}
