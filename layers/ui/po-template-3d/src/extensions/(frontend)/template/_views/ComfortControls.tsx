import { useId } from 'react';

import { motionDuration } from '../_domain/pov';
import { type Comfort, storageKey, type VerifiedOwnerSignal } from '../_domain/visuals';

export function ComfortControls({
  owner,
  comfort,
  setComfort,
  reduced,
}: {
  owner: VerifiedOwnerSignal;
  comfort: Comfort;
  setComfort: (next: Comfort) => void;
  reduced: boolean;
}) {
  const id = useId();
  return (
    <fieldset>
      <legend className="font-semibold text-po-hi">Comfort</legend>
      <p className="text-sm text-po-dim">
        {!storageKey(owner)
          ? 'This session only. Account not verified.'
          : owner.status === 'local-only'
            ? 'Saved in this browser'
            : 'Saved for your verified account'}
      </p>
      <label className="flex min-h-11 cursor-pointer items-center gap-3">
        <input
          type="checkbox"
          checked={comfort.paused}
          onChange={(event) => setComfort({ ...comfort, paused: event.currentTarget.checked })}
        />
        Pause animation
      </label>
      {(
        [
          ['system', 'Follow system'],
          ['reduced', 'Reduced motion'],
          ['full', 'Full motion'],
        ] as const
      ).map(([motion, label]) => (
        <label key={motion} className="flex min-h-11 cursor-pointer items-center gap-3">
          <input
            type="radio"
            name={id}
            checked={comfort.motion === motion}
            onChange={() => setComfort({ ...comfort, motion })}
          />
          {label}
        </label>
      ))}
      <fieldset>
        <legend className="font-medium">Camp lighting</legend>
        {(
          [
            ['theme', 'Follow theme'],
            ['day', 'Day'],
            ['dusk', 'Dusk'],
          ] as const
        ).map(([light, label]) => (
          <label key={light} className="flex min-h-11 cursor-pointer items-center gap-3">
            <input
              type="radio"
              name={id + '-light'}
              checked={comfort.light === light}
              onChange={() => setComfort({ ...comfort, light })}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <output className="text-sm text-po-dim">
        {comfort.paused ? 'Paused' : motionDuration(comfort.motion, reduced) ? 'Full motion' : 'Reduced motion'}
      </output>
    </fieldset>
  );
}
