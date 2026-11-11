# SQLite

`arc.sqlite` adds project scoped SQLite storage to ARC Studio.

## Install and configure

Install **SQLite** from **Plugin Store --> Store**. This is a host adapter. Its JavaScript runs in the ARC server process and its database workers can read and write files in the server account. Review the source and requested permissions before installing. ARC checks permissions for each node, but does not sandbox adapter code. Installation and updates require owner or admin approval.

Open **Plugin Store --> Installed --> Settings** for the active project and choose a database filename. The file is created inside that project's directory. Each project has its own file and settings. The default name is `arc.sqlite`.

The adapter uses the pinned `sql.js` WebAssembly SQLite engine. It does not need a native compiler or a separate SQLite service. Database writes are committed with an atomic file replacement. Keep regular backups of project data. The database is not encrypted by this adapter.

## Nodes

- **Query SQL** runs one read only `SELECT`, `WITH`, or `EXPLAIN` statement with bound JSON parameters.
- **Execute SQL** runs one `INSERT`, `UPDATE`, `DELETE`, or `REPLACE` statement.
- **Run Transaction** runs a bounded list of data changes in one all or nothing transaction.
- **Change Schema** runs one `CREATE`, `ALTER`, or `DROP` statement.
- **List Tables** returns the names of non internal tables and views.

Every node has an **Error Status** object output. Its `success` field is true when the operation completes and false when it fails. Its `message` field is empty on success and explains the failure otherwise. Failed operations return empty or zero values on their other outputs. The Exec output continues in either case, so check `Error Status.success` before using operation results.

Bind values with `?` placeholders and a JSON array, for example:

```sql
SELECT id, username FROM users WHERE guild_id = ? ORDER BY id LIMIT ?
```

Use parameters `[ "123456789012345678", 25 ]`. Do not put untrusted values into SQL text.

Query and transaction inputs are limited to 1 MiB. Statements are limited to 64 KiB. Transactions accept up to 100 statements. Query results return at most 500 rows and 1 MiB of JSON. Database files are limited to 64 MiB. Each operation has a configurable timeout from 500 ms to 10 seconds. Long running work is isolated in a worker that is terminated when the timeout expires.

SQLite `INTEGER` values are returned as JavaScript numbers. For integer identifiers outside JavaScript's safe integer range, cast them to text in SQL or use a `RETURNING` clause to get inserted values. Binary values can be bound using an object such as `{ "$blobBase64": "AAECAw==" }` and are returned in the same form.

## Permissions

Grant capabilities per project in Plugin Store:

- `sqlite.read` allows queries and table listing.
- `sqlite.write` allows data changes and transactions.
- `sqlite.schema` allows table, index, view, and other schema changes.

ARC's project permissions do not sandbox the adapter.

## Exported bots

Bot exports that use SQLite nodes include the adapter, its license, and the pinned `sql.js` dependency. The database file is stored in the exported bot's project directory. Exported bots do not use ARC's project permission enforcement.

## License

The adapter is MIT licensed. The `sql.js` package is MIT licensed and is identified in `arc-plugin.json`.
