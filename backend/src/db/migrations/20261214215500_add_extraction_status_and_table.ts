import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

const uuidType = sql`char(36) character set ascii collate ascii_bin`;
const tableOptions = sql`ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`;

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .alterTable('referral_documents')
    .addColumn(
      'processing_status',
      sql`enum('pending', 'processing', 'completed', 'failed')`,
      (column) => column.notNull().defaultTo('pending'),
    )
    .addColumn('processing_error', 'varchar(1000)')
    .addColumn('processed_at', 'datetime(3)')
    .execute();

  await db.schema
    .createIndex('referral_documents_organisation_id_unique')
    .unique()
    .on('referral_documents')
    .columns(['organisation_id', 'id'])
    .execute();

  await db.schema
    .createIndex('referral_documents_organisation_status_idx')
    .on('referral_documents')
    .columns(['organisation_id', 'processing_status', 'created_at'])
    .execute();

  await db.schema
    .createTable('referral_extractions')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('referral_id', uuidType, (column) => column.notNull())
    .addColumn('document_id', uuidType, (column) => column.notNull())
    .addColumn('extracted_text', sql`mediumtext`)
    .addColumn('patient_name', 'varchar(255)')
    .addColumn('patient_name_confidence', sql`decimal(3, 2)`)
    .addColumn('patient_dob', 'date')
    .addColumn('patient_dob_confidence', sql`decimal(3, 2)`)
    .addColumn('patient_mrn', 'varchar(64)')
    .addColumn('patient_mrn_confidence', sql`decimal(3, 2)`)
    .addColumn('referring_practice', 'varchar(255)')
    .addColumn('referring_practice_confidence', sql`decimal(3, 2)`)
    .addColumn('referring_doctor', 'varchar(255)')
    .addColumn('referring_doctor_confidence', sql`decimal(3, 2)`)
    .addColumn('letter_date', 'date')
    .addColumn('letter_date_confidence', sql`decimal(3, 2)`)
    .addColumn('urgency', sql`enum('routine', 'soon', 'urgent')`)
    .addColumn('urgency_confidence', sql`decimal(3, 2)`)
    .addColumn(
      'suggested_specialty',
      sql`enum('cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other')`,
    )
    .addColumn('suggested_specialty_confidence', sql`decimal(3, 2)`)
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('updated_at', 'datetime(3)', (column) =>
      column
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP(3)`)
        .modifyEnd(sql`ON UPDATE CURRENT_TIMESTAMP(3)`),
    )
    .addUniqueConstraint('referral_extractions_document_unique', ['document_id'])
    .addForeignKeyConstraint(
      'referral_extractions_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .addForeignKeyConstraint(
      'referral_extractions_referral_same_organisation_fk',
      ['organisation_id', 'referral_id'],
      'referrals',
      ['organisation_id', 'id'],
    )
    .addForeignKeyConstraint(
      'referral_extractions_document_same_organisation_fk',
      ['organisation_id', 'document_id'],
      'referral_documents',
      ['organisation_id', 'id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('referral_extractions_organisation_referral_idx')
    .on('referral_extractions')
    .columns(['organisation_id', 'referral_id'])
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('referral_extractions').execute();
  await db.schema
    .dropIndex('referral_documents_organisation_status_idx')
    .on('referral_documents')
    .execute();
  await db.schema
    .dropIndex('referral_documents_organisation_id_unique')
    .on('referral_documents')
    .execute();
  await db.schema
    .alterTable('referral_documents')
    .dropColumn('processed_at')
    .dropColumn('processing_error')
    .dropColumn('processing_status')
    .execute();
}
