export interface AuthConfig {
  jwtSecret: string;
  jwtIssuer: string;
  sessionTtlSeconds: number;
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const jwtSecret = env.JWT_SECRET?.trim();
  if (!jwtSecret) {
    throw new Error('Missing required environment variable: JWT_SECRET');
  }
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters long');
  }

  const jwtIssuer = env.JWT_ISSUER?.trim() || 'heron-referrals';

  const rawTtl = env.AUTH_SESSION_TTL_SECONDS?.trim();
  const sessionTtlSeconds = rawTtl ? Number(rawTtl) : 86400;
  if (!Number.isInteger(sessionTtlSeconds) || sessionTtlSeconds <= 0) {
    throw new Error('AUTH_SESSION_TTL_SECONDS must be a positive integer');
  }

  return {
    jwtSecret,
    jwtIssuer,
    sessionTtlSeconds,
  };
}
