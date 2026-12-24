# Working with the collected data

The database on the server is the collection itself. The collector writes to it
around the clock, on a virtual machine with 7.8 GB of memory and one disk. Every
query you run there shares that memory and that disk with the collector.

This page says what can safely run on the live database, and where to run the
rest.

## In short

- **Until 15 Apr 2027:** small queries on the live database, with the
  `analysis` login. Nothing in the collection is final before then anyway.
- **From 15 Apr 2027:** phase 1 (1 Jan – 31 Mar) is frozen and exported to
  Parquet files. Analyse those.
- **From 1 Oct 2027:** the same for phase 2 (deletions, 1 Apr – 30 Sep).

Why 15 Apr and not 1 Apr: a row can reach the collector up to 14 days after its
event, for example when a server comes back online and replays its history. So
phase 1 is complete only 14 days after it ends.

## Connecting

Put two lines in `.env` at the root of the repo:

```
db_host=<the server>
analysis_pw=<ask whoever runs the server>
```

Then connect as `analysis`:

```r
readRenviron(".env")
con <- DBI::dbConnect(
  RPostgres::Postgres(),
  dbname = "collector-db",
  host = Sys.getenv("db_host"),
  port = 5432,
  user = "analysis",
  password = Sys.getenv("analysis_pw"),
  timezone = "UTC",
  bigint = "numeric"
)
```

Never use the `collector` login for analysis. It owns the tables, so a mistake
made with it changes the collection.

## What the `analysis` login can do

- **Read every table**, including the monthly partitions added later.
- **Write nothing:** no inserts, no tables, no temporary tables.
- **Temporary files: at most 10 GB per process.** A sort or a join that does not
  fit in memory writes temporary files to the disk the collection is on. A query
  that goes over the limit is cancelled with `temporary file size exceeds
  temp_file_limit`. With its two parallel workers, one query can write up to
  30 GB. The limit cannot be raised from a session.
- **A query stops after 1 hour** (`canceling statement due to statement
  timeout`). You can raise this for one session with
  `SET statement_timeout = '3h'`, but a query that needs it usually belongs on
  an export (below).
- **A transaction left open is closed after 15 minutes.**
- **At most 4 connections at once.**

## What runs fine on the live database

- **Counts and summaries over a time window, filtered on the table's partition
  key.** That is `indexedAt` for `post`, `engagement` and `media`, and
  `deletedAt` for `post_deletion` and `engagement_deletion`. Postgres then reads
  only the months in the window. `label` and `account_event` are small enough to
  read whole.
- **Looking up given posts** by `uri`.
- **A few thousand rows to look at**, with `head()`.
- **`collection-status.qmd`.** It aggregates in the database, and it caches the
  days that can no longer change.

Aggregate in the database, and `collect()` only the result.

## What does not

- **Joins of whole tables**, for example every post with all its engagement over
  months.
- **`collect()` of millions of rows.**
- **Sorting, or `distinct()`, over whole tables.**
- **`compute()` and `copy_to()` in dbplyr.** They create temporary tables, which
  the login cannot do. To join against a short list of ids, use
  `dbplyr::copy_inline()`, which sends the values along with the query.
- **Anything that needs more than an hour.**

## Where to run the rest

1. **Wait for the export.** From 15 Apr 2027 for phase 1 and from 1 Oct 2027
   for phase 2, the tables are exported to Parquet with checksums and copied off
   the server. Read them with `arrow::open_dataset()` or DuckDB, on any
   machine. No database is needed, and there are no limits.
2. **Export a slice yourself.** If you need more than the live limits allow
   before then, copy one week at a time to a file, windowed on the partition
   key, and analyse the file:

   ```sh
   PGPASSWORD="$analysis_pw" psql -q -h "$db_host" -U analysis -d collector-db <<'SQL' | gzip > post-2027-01-01.csv.gz
   copy (
     select * from post
     where "indexedAt" >= '2027-01-01 00:00+00' and "indexedAt" < '2027-01-08 00:00+00'
   ) to stdout (format csv, header)
   SQL
   ```

   This reads a lot, but writes no temporary files, and one week stays well
   under the hour.
3. **Restore the backup elsewhere.** The server's disk is backed up daily. For a
   full copy before 15 Apr, IT can restore it on another machine, where none of
   these limits apply.

## Why these rules

An analysis query on the live database can harm the collection in five ways:

- **Fill the disk** with temporary files. A full disk stopped the collection on
  11 Dec 2026.
- **Slow down the collector's writes.** A large query reads at full disk speed
  and pushes the collector's data out of memory. In November 2026, Postgres had
  read 17 TB in 69 days.
- **Keep autovacuum from cleaning up the collector's tables**, for as long as
  the query or its transaction stays open.
- **Hold up the collector once a month.** In the first hour of each month (UTC),
  the collector creates the tables for the month after next. That has to wait
  until every query reading the same table has finished, and the collector's
  writes wait behind it.
- **Change the data by mistake**, with the `collector` login.

The `analysis` login's limits turn each of these into a failed query instead.

## Setting up the login

This is for whoever runs the server. Put `analysis_pw` in `.env` on the server
(for example from `openssl rand -hex 16`), then run `docker compose up -d`.

The collector creates the login. At every start, it sets the password again
from `.env`, and the limits from `src/util/analysisRole.ts`, so a change to
either takes effect at the next start. Its log then says `analysis login set
up`. The same works on a local test stack.
