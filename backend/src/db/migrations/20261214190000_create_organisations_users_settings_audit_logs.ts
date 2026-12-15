import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

const uuidType = sql`char(36) character set ascii collate ascii_bin`;
const tableOptions = sql`ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`;

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('organisations')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('name', 'varchar(255)', (column) => column.notNull())
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('updated_at', 'datetime(3)', (column) =>
      column
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP(3)`)
        .modifyEnd(sql`ON UPDATE CURRENT_TIMESTAMP(3)`),
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createTable('users')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('name', 'varchar(255)', (column) => column.notNull())
    .addColumn('email', 'varchar(254)', (column) => column.notNull())
    .addColumn('password_hash', 'varchar(255)', (column) => column.notNull())
    .addColumn(
      'role',
      sql`enum('admin', 'coordinator', 'clinician')`,
      (column) => column.notNull(),
    )
    .addColumn('timezone', 'varchar(64)', (column) => column.notNull())
    .addColumn('is_active', 'boolean', (column) =>
      column.notNull().defaultTo(true),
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
    .addUniqueConstraint('users_organisation_email_unique', [
      'organisation_id',
      'email',
    ])
    .addUniqueConstraint('users_organisation_id_unique', [
      'organisation_id',
      'id',
    ])
    .addForeignKeyConstraint(
      'users_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('users_organisation_role_active_idx')
    .on('users')
    .columns(['organisation_id', 'role', 'is_active'])
    .execute();

  await db.schema
    .createTable('organisation_settings')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('timezone', 'varchar(64)', (column) => column.notNull())
    .addColumn('urgent_deadline_business_hours', sql`int unsigned`, (column) =>
      column.notNull().defaultTo(48),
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
    .addUniqueConstraint('organisation_settings_organisation_unique', [
      'organisation_id',
    ])
    .addForeignKeyConstraint(
      'organisation_settings_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createTable('audit_logs')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('actor_user_id', uuidType)
    .addColumn('action', 'varchar(100)', (column) => column.notNull())
    .addColumn('entity_type', 'varchar(100)', (column) => column.notNull())
    .addColumn('entity_id', uuidType, (column) => column.notNull())
    .addColumn('details', 'json', (column) => column.notNull())
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addForeignKeyConstraint(
      'audit_logs_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .addForeignKeyConstraint(
      'audit_logs_actor_same_organisation_fk',
      ['organisation_id', 'actor_user_id'],
      'users',
      ['organisation_id', 'id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('audit_logs_organisation_created_idx')
    .on('audit_logs')
    .columns(['organisation_id', 'created_at'])
    .execute();

  await db.schema
    .createIndex('audit_logs_organisation_entity_created_idx')
    .on('audit_logs')
    .columns(['organisation_id', 'entity_type', 'entity_id', 'created_at'])
    .execute();

  await db.schema
    .createIndex('audit_logs_organisation_actor_created_idx')
    .on('audit_logs')
    .columns(['organisation_id', 'actor_user_id', 'created_at'])
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('audit_logs').execute();
  await db.schema.dropTable('organisation_settings').execute();
  await db.schema.dropTable('users').execute();
  await db.schema.dropTable('organisations').execute();
}
