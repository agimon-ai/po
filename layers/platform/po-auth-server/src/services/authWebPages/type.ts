/** Routes the inline pages call. Pages stay under `/api/` so po-web's service worker never answers them. */
export interface AuthWebRoutes {
  invitations?: string;
  signIn: string;
  ownerSession: string;
  authBase: string;
  csrfHeader: string;
  /** The forgot-password page. Absent hides the sign-in page's reset link. */
  forgotPassword?: string;
  /** Where a reset email's link lands with its token. Required with `forgotPassword`. */
  resetPassword?: string;
}

/** One of the person's orgs, as the org and device pages list them. */
export interface AuthOrgChoice {
  org: string;
  name: string;
  role: string;
}

/** Which sign-in methods the page shows. */
export interface AuthSignInMethods {
  emailPassword: boolean;
  /** False hides public sign-up, as on a host that cannot mail a confirmation link. Absent shows it. */
  signUp?: boolean;
  /** True shows "Forgot your password?" with email and password, only on a host that can send the reset mail. */
  passwordReset?: boolean;
  emailOtp?: boolean;
  magicLink: boolean;
  google: boolean;
  github: boolean;
  /** Absent hides the button, for a deployment that offers only Google and GitHub. */
  microsoft?: boolean;
  apple?: boolean;
}
