export const PARTNER_REQUEST_LIMIT = 60;
export const PARTNER_WINDOW_SECONDS = 60;

export type PartnerRateLimit = (keyId: string) => Promise<number | undefined>;

type EvalRedis = (script: string, options: { keys: string[]; arguments: string[] }) => Promise<unknown>;

export function createPartnerRateLimit(evaluate: EvalRedis): PartnerRateLimit {
  return async (keyId) => {
    const retryAfter = await evaluate(`
      local count = redis.call('INCR', KEYS[1])
      if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
      if count <= tonumber(ARGV[2]) then return 0 end
      return math.max(1, redis.call('TTL', KEYS[1]))
    `, {
      keys: ['heron:partner:v1:rate:' + keyId],
      arguments: [String(PARTNER_WINDOW_SECONDS), String(PARTNER_REQUEST_LIMIT)],
    });
    if (typeof retryAfter !== 'number') throw new Error('Unexpected Redis rate limit result');
    return retryAfter || undefined;
  };
}
