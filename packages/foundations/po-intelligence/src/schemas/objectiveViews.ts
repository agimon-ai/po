import { Schema } from 'effect';

import { mutableStruct, objectiveGuard, objectiveText, positiveInteger } from './objectiveFields';

const id = objectiveText(200);

/** Po checks size and which numbers the page may show. What it shows and how is up to its author. */
const ObjectiveViewSchema = mutableStruct({
  viewId: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/)),
  title: objectiveText(120),
  html: objectiveText(200_000),
  objectives: Schema.mutable(
    Schema.Array(
      mutableStruct({
        ownerType: Schema.Literals(['organization', 'workspace', 'position']),
        ownerId: id,
        objectiveId: id,
      }),
    ),
  ).check(Schema.isMaxLength(50)),
});
export type ObjectiveViewInput = typeof ObjectiveViewSchema.Type;

const ObjectiveViewRemovalSchema = mutableStruct({ viewId: id });

const correctionId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{8,64}$/));
const words = objectiveText(2_000).check(Schema.isPattern(/\S/));

/** The client makes the ID before it sends, so a repeat after a lost reply saves one correction. */
const ViewCorrectionSchema = mutableStruct({ correctionId, version: positiveInteger, text: words });
export type ViewCorrectionInput = typeof ViewCorrectionSchema.Type;

const ViewCorrectionAnswerSchema = mutableStruct({ correctionId, text: words });
export type ViewCorrectionAnswerInput = typeof ViewCorrectionAnswerSchema.Type;
export const isObjectiveView = objectiveGuard(ObjectiveViewSchema);
export const isObjectiveViewRemoval = objectiveGuard(ObjectiveViewRemovalSchema);
export const isViewCorrection = objectiveGuard(ViewCorrectionSchema);
export const isViewCorrectionAnswer = objectiveGuard(ViewCorrectionAnswerSchema);
