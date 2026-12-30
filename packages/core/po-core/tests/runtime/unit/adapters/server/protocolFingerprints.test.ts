import { contractFingerprint } from '@agimon-ai/po-transport';
import { expect, it } from 'vitest';

import { PoChannelsContract } from '../../../../../src/schemas/protocolChannelsContract';
import { PoHubContract } from '../../../../../src/schemas/protocolHubContract';
import { PoSessionContract } from '../../../../../src/schemas/protocolSessionContract';
import { PoThreadContract } from '../../../../../src/schemas/protocolThreadContract';

/**
 * Contracts stay at `version: 1`, so any shape change refuses every client built before it with
 * "update required". A changed fingerprint here must be a reviewed decision, not a side effect.
 * The hub carries host-set interaction on session summaries so authenticated container handoff preserves policy.
 * A session reads one saved entry back by id, which is how clients fetch the images a transcript sends by reference.
 * Hub session summaries carry `pendingApprovalCount` so the session list can show a session waiting for approval.
 * Clients must update for session summaries with optional `backgroundJobs` (name and start time).
 * Workspace views carry the server-owned `kind: session` classification. Updated clients are required so the
 * internal backing workspace never appears as a user workspace (explicitly approved for workspace-free sessions).
 * Session messages carry the sender's device `timeZone`, so a remote host learns the person's zone. Approved as a
 * breaking change: clients built before it must update.
 * Repinned when Po moved onto its own contract vocabulary and Chord's `/next` wire (approved clear cut, no old
 * clients served).
 * Hub native compositions carry optional `localeCatalogs` so the phone renders session translations.
 * Approved as a breaking change: clients built before it must update.
 * Repinned for Chord 1.8.0 (flat remote contracts and link protocol v4; clients built on earlier Chord must update).
 * Repinned when po-contract's fingerprint (64-bit FNV-1a over canonical TypeBox spec JSON) replaced Chord's
 * normal-form hash. Chord clients are already refused at the wire-version handshake (approved option A).
 * Contract shapes are unchanged.
 * A plain assertion, not a snapshot, so `vitest -u` cannot repin it: `pendingAsks` once slipped into the hub shape that
 * way and told every installed app to update.
 */
it('keeps the wire contract shapes clients bind to', () => {
  expect(
    Object.fromEntries(
      [PoHubContract, PoSessionContract, PoThreadContract, PoChannelsContract].map((contract) => [
        `${contract.name}@${contract.spec.version}`,
        contractFingerprint(contract),
      ]),
    ),
  ).toEqual({
    'po.channels@1': '46583dde9f3cfe1c',
    'po.hub@1': 'feebe86ea55c699d',
    'po.session@1': '400711f56bfc01ca',
    'po.thread@1': '416e3b14aedc8e64',
  });
});
