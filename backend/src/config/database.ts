import { Kysely, MysqlDialect } from 'kysely';
import { createPool } from 'mysql2';
import type { Database } from '../db/types.js';

function requiredEnvironmentVariable(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const port = Number(process.env.MYSQL_PORT ?? 3306);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('MYSQL_PORT must be an integer between 1 and 65535');
}

export const database = new Kysely<Database>({
  dialect: new MysqlDialect({
    pool: createPool({
      host: requiredEnvironmentVariable('MYSQL_HOST'),
      port,
      database: requiredEnvironmentVariable('MYSQL_DATABASE'),
      user: requiredEnvironmentVariable('MYSQL_USER'),
      password: requiredEnvironmentVariable('MYSQL_PASSWORD'),
      connectionLimit: 5,
      connectTimeout: 5000,
      waitForConnections: true,
      timezone: 'Z',
    }),
  }),
});
