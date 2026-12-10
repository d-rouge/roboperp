export interface UserDocument {
  /** Lower-cased user name. */
  _id: string;
  passwordSalt: string;
  passwordHash: string;
  createdAt: Date;
  updatedAt: Date;
  disabled?: boolean;
}

export interface SessionDocument {
  /** SHA-256 digest of the bearer token. */
  _id: string;
  username: string;
  createdAt: Date;
  expiresAt: Date;
  ip?: string;
  userAgent?: string;
}

export interface AuthenticatedUser {
  username: string;
}

export interface AuthRequestContext {
  ip?: string;
  userAgent?: string;
}

export interface IssuedSession {
  token: string;
  expiresAt: Date;
  user: AuthenticatedUser;
}
