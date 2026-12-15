import type { Generated } from 'kysely';

export type ExportStatus = 'pending' | 'processing' | 'ready' | 'failed' | 'expired';

export interface CsvExportsTable {
  id: string;
  organisation_id: string;
  user_id: string;
  query_string: string;
  status: Generated<ExportStatus>;
  attempts: Generated<number>;
  lease_token: string | null;
  dispatch_at: Date | null;
  lease_until: Date | null;
  expires_at: Date;
  cleanup_at: Date | null;
  created_at: Date;
  row_count: number | null;
  byte_count: number | null;
}
