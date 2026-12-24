import { sql } from 'kysely'
import { Database } from '../db/index.js'

/**
 * R0.4: the `analysis` login, for queries on the live database that cannot
 * harm the collection. scripts/README.md says what to run with it.
 *
 * The collector sets it up at every start from COLLECTOR_ANALYSIS_PASSWORD, so
 * the password and the limits always match .env and this file. That is the
 * difference from the collector's own password: Postgres reads
 * POSTGRES_PASSWORD only when it creates an empty database, never again.
 *
 * Needs the collector's login to be a superuser. In the postgres image it is:
 * POSTGRES_USER is created as one.
 */
export const ensureAnalysisRole = async (
  db: Database,
  password: string,
): Promise<void> => {
  await db.transaction().execute(async (trx) => {
    // A statement like ALTER ROLE takes no bind parameters. So the password is
    // bound to a setting that lasts only for this transaction, and format('%L')
    // quotes it into the statement inside Postgres.
    await sql`select set_config('collector.analysis_password', ${password}, true)`.execute(
      trx,
    )
    await sql`
      do $$
      begin
        if not exists (select from pg_roles where rolname = 'analysis') then
          create role analysis;
        end if;
        execute format(
          'alter role analysis with login nosuperuser nocreatedb nocreaterole '
            || 'noreplication nobypassrls connection limit 4 password %L',
          current_setting('collector.analysis_password'));

        -- reads every table and view, including partitions created later
        grant pg_read_all_data to analysis;

        -- Nothing it could write to the disk outside its limits. Temporary
        -- tables (compute() and copy_to() in dbplyr) are ordinary files on the
        -- disk Postgres needs, and temp_file_limit does not count them. Neither
        -- revoke touches the collector, which is a superuser.
        execute format('revoke temporary on database %I from public', current_database());
        revoke create on schema public from public;
      end
      $$
    `.execute(trx)

    // Defaults for every session of the role, replaced as a whole, so that a
    // limit removed here is removed from the database too. Only a superuser can
    // change temp_file_limit, so that one holds. A session can SET the others
    // itself.
    //
    // temp_file_limit counts per process, and each parallel worker is a
    // process: with two workers, one query can write up to 3 x 10 GB.
    await sql`alter role analysis reset all`.execute(trx)
    await sql`alter role analysis set temp_file_limit = '10GB'`.execute(trx)
    await sql`alter role analysis set max_parallel_workers_per_gather = 2`.execute(trx)
    await sql`alter role analysis set statement_timeout = '1h'`.execute(trx)
    // an open transaction keeps autovacuum from cleaning up the collector's tables
    await sql`alter role analysis set idle_in_transaction_session_timeout = '15min'`.execute(
      trx,
    )
    await sql`alter role analysis set default_transaction_read_only = on`.execute(trx)
  })
}
