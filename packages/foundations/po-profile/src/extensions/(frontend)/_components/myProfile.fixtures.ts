/** Story-only fixtures. No account lookup, host calls, or persistence. */
import type { MyProfileDraft } from './myProfileTypes';

export const emptyPerson = { name: '', occupation: '', objective: '', aboutMe: '' };
export const examplePerson = {
  name: 'Maya Chen',
  occupation: 'Product designer',
  objective: 'Make time for focused, thoughtful work.',
  aboutMe: 'I prefer clear options and a little time to think. Keep suggestions practical and explain trade-offs.',
};
export type MyProfileState =
  | 'empty'
  | 'prefilled'
  | 'populated'
  | 'saving'
  | 'validation'
  | 'conflict'
  | 'unavailable'
  | 'loading'
  | 'long'
  | 'synced';
export function draftFor(state: MyProfileState): MyProfileDraft {
  if (state === 'empty' || state === 'loading' || state === 'unavailable') return { ...emptyPerson };
  if (state === 'prefilled') return { ...emptyPerson, name: examplePerson.name };
  if (state === 'validation') return { ...examplePerson, name: '' };
  if (state === 'long')
    return {
      ...examplePerson,
      occupation: 'Independent product designer, researcher, facilitator, and community organiser',
      aboutMe: examplePerson.aboutMe.repeat(3),
    };
  return { ...examplePerson };
}
