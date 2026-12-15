import type { UserRole } from '../db/types.js';

export interface AuthenticatedUser {
  userId: string;
  organisationId: string;
  role: UserRole;
  email: string;
  name: string;
  timezone: string;
  sessionId: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthenticatedUser;
    }
  }
}
