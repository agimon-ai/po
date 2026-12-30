import type { Static } from 'typebox';

import type { PersonProfileSchema, UpdatePersonAvatarSchema, UpdatePersonProfileSchema } from '../schemas/apiContracts';

export type PersonProfile = Static<typeof PersonProfileSchema>;
export type UpdatePersonProfile = Static<typeof UpdatePersonProfileSchema>;
export type UpdatePersonAvatar = Static<typeof UpdatePersonAvatarSchema>;
