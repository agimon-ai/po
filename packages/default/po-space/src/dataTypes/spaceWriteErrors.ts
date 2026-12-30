import { ArtifactAccessError } from '@agimon-ai/po-artifact/artifactFiles';

export class SpaceWriteError extends ArtifactAccessError {
  override readonly _tag = 'SpaceWriteError' as const;
  readonly reason: 'exists' | 'read-only';
  readonly filePath?: string;

  constructor(props: { readonly reason: 'exists' | 'read-only'; readonly filePath?: string }) {
    super({
      message: props.reason === 'exists' ? 'A file with this name already exists.' : 'This space is read-only.',
      status: props.reason === 'exists' ? 409 : 403,
    });
    this.reason = props.reason;
    this.filePath = props.filePath;
  }
}
