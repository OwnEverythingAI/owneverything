-- Runs once, when the Postgres volume is first initialised (as POSTGRES_USER).
-- owneverything_test is a disposable database for `pnpm test` and the browser
-- tests. It is not backed up and must never hold real records.
CREATE DATABASE owneverything_test OWNER owneverything;
