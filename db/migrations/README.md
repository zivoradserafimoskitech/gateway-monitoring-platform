# Schema changes

`db/schema.ts` describes the schema; `npm run db:setup` brings a database to it.

1. Change `db/schema.ts`.
2. Add `NNNN_what_it_does.sql` here, with the next number, written by hand.
   Separate statements with `--> statement-breakpoint`.
3. Run `npm run db:snapshot`. It regenerates `db/snapshot/schema.sql`, which is
   what a NEW database is created from.
4. Run `MYSQL_TEST_URL=mysql://… npx vitest run tests/db-setup.test.ts`. It
   builds one database from the snapshot and one from the migrations and
   compares them column by column; CI does the same.

Rules that keep an update without downtime possible — during one, the previous
version of the application runs against the new schema:

- Only add: tables, nullable columns or columns with a default, indexes. Remove
  something at least one release after the last code that used it.
- Never edit a file that has been released. `db:setup` refuses to continue when
  a migration it already applied has changed.

`meta/` belongs to drizzle-kit's own journal, which stops at 0013 and is kept
only so that databases created from it are recognised. `drizzle-kit generate`,
`migrate` and `push` are not used here.
