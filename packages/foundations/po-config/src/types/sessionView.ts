export interface SessionView {
  sessionId: string;
  revision: number;
  repositoryName: string;
  profile: string | null;
  preset: string;
  domains: string[];
  layers: string[];
  modes: string[];
}
