import { database } from '../config/database.js';
import { KyselyAuditRepository } from './repository.js';
import { AuditService } from './service.js';

export const auditRepository = new KyselyAuditRepository(database);
export const auditService = new AuditService(auditRepository);
