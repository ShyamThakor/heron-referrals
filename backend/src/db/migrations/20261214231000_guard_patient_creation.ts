import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('patient_identity_guards')
    .addColumn('organisation_id', sql`char(36) character set ascii collate ascii_bin`, (column) => column.notNull())
    .addColumn('identity_key', sql`char(64) character set ascii collate ascii_bin`, (column) => column.notNull())
    .addPrimaryKeyConstraint('patient_identity_guards_pk', ['organisation_id', 'identity_key'])
    .addForeignKeyConstraint('patient_identity_guards_organisation_fk', ['organisation_id'], 'organisations', ['id'])
    .modifyEnd(sql`ENGINE=InnoDB`)
    .execute();

  await db.schema.createIndex('patients_organisation_dob_idx')
    .on('patients').columns(['organisation_id', 'date_of_birth']).execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropIndex('patients_organisation_dob_idx').on('patients').execute();
  await db.schema.dropTable('patient_identity_guards').execute();
}
