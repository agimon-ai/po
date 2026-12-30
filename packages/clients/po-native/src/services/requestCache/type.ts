/** One request's last answer. Data stays while it reloads, and a failed reload keeps it. */
export interface CachedRequest<T> {
  data?: T;
  error?: string;
  loading: boolean;
}
