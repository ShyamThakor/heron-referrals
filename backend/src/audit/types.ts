export interface AuditLogEntry {
  id: string;
  organisationId: string;
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  details: Record<string, unknown>;
  createdAt: Date;
}

export interface RecordAuditEventInput {
  organisationId: string;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  details?: Record<string, unknown>;
  createdAt?: Date;
}

export interface RecordUserAuditEventInput {
  action: string;
  entityType: string;
  entityId: string;
  details?: Record<string, unknown>;
  organisationId?: string;
  createdAt?: Date;
}

export interface GetEntityAuditHistoryInput {
  organisationId: string;
  entityType: string;
  entityId: string;
  page?: number;
  pageSize?: number;
}

export interface PaginatedAuditHistory {
  items: AuditLogEntry[];
  total: number;
  page: number;
  pageSize: number;
}
