import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

const uuidType = sql`char(36) character set ascii collate ascii_bin`;
const tableOptions = sql`ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`;

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('patients')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('full_name', 'varchar(255)', (column) => column.notNull())
    .addColumn('date_of_birth', 'date', (column) => column.notNull())
    .addColumn('clinic_mrn', 'varchar(64)')
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('updated_at', 'datetime(3)', (column) =>
      column
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP(3)`)
        .modifyEnd(sql`ON UPDATE CURRENT_TIMESTAMP(3)`),
    )
    .addUniqueConstraint('patients_organisation_mrn_unique', [
      'organisation_id',
      'clinic_mrn',
    ])
    .addUniqueConstraint('patients_organisation_id_unique', [
      'organisation_id',
      'id',
    ])
    .addForeignKeyConstraint(
      'patients_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('patients_organisation_name_dob_idx')
    .on('patients')
    .columns(['organisation_id', 'full_name', 'date_of_birth'])
    .execute();

  await db.schema
    .createTable('referrals')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('patient_id', uuidType)
    .addColumn(
      'status',
      sql`enum('received', 'awaiting_triage', 'on_hold', 'rejected', 'triaged', 'booked', 'seen')`,
      (column) => column.notNull().defaultTo('received'),
    )
    .addColumn('received_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('referring_practice', 'varchar(255)')
    .addColumn('referring_doctor', 'varchar(255)')
    .addColumn('letter_date', 'date')
    .addColumn('urgency', sql`enum('routine', 'soon', 'urgent')`)
    .addColumn(
      'specialty',
      sql`enum('cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other')`,
    )
    .addColumn('priority', sql`enum('low', 'normal', 'high', 'urgent')`)
    .addColumn('external_reference', 'varchar(255)')
    .addColumn('version', sql`int unsigned`, (column) =>
      column.notNull().defaultTo(1),
    )
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('updated_at', 'datetime(3)', (column) =>
      column
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP(3)`)
        .modifyEnd(sql`ON UPDATE CURRENT_TIMESTAMP(3)`),
    )
    .addUniqueConstraint('referrals_organisation_id_unique', [
      'organisation_id',
      'id',
    ])
    .addForeignKeyConstraint(
      'referrals_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .addForeignKeyConstraint(
      'referrals_patient_same_organisation_fk',
      ['organisation_id', 'patient_id'],
      'patients',
      ['organisation_id', 'id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('referrals_organisation_status_received_idx')
    .on('referrals')
    .columns(['organisation_id', 'status', 'received_at'])
    .execute();

  await db.schema
    .createIndex('referrals_organisation_patient_idx')
    .on('referrals')
    .columns(['organisation_id', 'patient_id'])
    .execute();

  await db.schema
    .createIndex('referrals_organisation_updated_idx')
    .on('referrals')
    .columns(['organisation_id', 'updated_at', 'id'])
    .execute();

  await db.schema
    .createIndex('referrals_organisation_external_ref_idx')
    .on('referrals')
    .columns(['organisation_id', 'external_reference'])
    .execute();

  await db.schema
    .createTable('referral_documents')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('referral_id', uuidType, (column) => column.notNull())
    .addColumn('original_filename', 'varchar(255)', (column) => column.notNull())
    .addColumn('storage_key', 'varchar(512)', (column) => column.notNull())
    .addColumn('mime_type', 'varchar(127)', (column) => column.notNull())
    .addColumn('file_size_bytes', sql`bigint unsigned`, (column) =>
      column.notNull(),
    )
    .addColumn('uploaded_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addUniqueConstraint('referral_documents_storage_key_unique', ['storage_key'])
    .addForeignKeyConstraint(
      'referral_documents_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .addForeignKeyConstraint(
      'referral_documents_referral_same_organisation_fk',
      ['organisation_id', 'referral_id'],
      'referrals',
      ['organisation_id', 'id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('referral_documents_organisation_referral_idx')
    .on('referral_documents')
    .columns(['organisation_id', 'referral_id', 'created_at'])
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('referral_documents').execute();
  await db.schema.dropTable('referrals').execute();
  await db.schema.dropTable('patients').execute();
}
