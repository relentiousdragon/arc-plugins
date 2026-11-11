import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeSqliteProject, executeSqliteNode } from '../runtime.js';
//
async function withProject(run) {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-sqlite-test-'));
  const config = { __projectDir: projectDir, databaseFile: 'test.sqlite', timeoutMs: 2000 };
  try {
    await run({ projectDir, config });
  } finally {
    await closeSqliteProject(projectDir);
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
}

async function execute(node, input, config) {
  return executeSqliteNode(`arc.sqlite.${node}`, input, config);
}

function assertSuccessful(result) {
  assert.deepEqual(result.error, { success: true, message: '' });
}

function assertFailed(result, message) {
  assert.equal(result.error.success, false);
  assert.match(result.error.message, message);
}

test('creates a project database and returns bounded parameterized query results', async () => {
  await withProject(async ({ projectDir, config }) => {
    await execute('schema', {
      sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, data BLOB)'
    }, config);
    assertSuccessful(await execute('schema', {
      sql: 'CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, data BLOB)'
    }, config));
    const inserted = await execute('execute', {
      sql: 'INSERT INTO users (name, data) VALUES (?, ?)',
      parameters: '[ "Ada", { "$blobBase64": "AAECAw==" } ]'
    }, config);
    assertSuccessful(inserted);
    assert.equal(inserted.changes, 1);

    await execute('execute', { sql: 'INSERT INTO users (name) VALUES (?)', parameters: '["Grace"]' }, config);
    const result = await execute('query', {
      sql: 'SELECT id, name, data FROM users WHERE name = ? ORDER BY id',
      parameters: '["Ada"]',
      max_rows: 1
    }, config);

    assertSuccessful(result);
    assert.equal(result.row_count, 1);
    assert.equal(result.truncated, false);
    assert.deepEqual(JSON.parse(result.columns), ['id', 'name', 'data']);
    assert.deepEqual(JSON.parse(result.rows), [{ id: 1, name: 'Ada', data: { $blobBase64: 'AAECAw==' } }]);
    const tables = await execute('list-tables', {}, config);
    assertSuccessful(tables);
    assert.deepEqual(JSON.parse(tables.tables), ['users']);
    assert.equal(fs.statSync(path.join(projectDir, 'test.sqlite')).mode & 0o777, 0o600);
  });
});

test('limits query rows and rejects writes from the read-only node', async () => {
  await withProject(async ({ config }) => {
    await execute('schema', { sql: 'CREATE TABLE items (value INTEGER)' }, config);
    await execute('execute', { sql: 'INSERT INTO items VALUES (1), (2), (3)' }, config);

    const result = await execute('query', { sql: 'SELECT value FROM items ORDER BY value', max_rows: 2 }, config);
    assert.equal(result.row_count, 2);
    assert.equal(result.truncated, true);
    assert.deepEqual(JSON.parse(result.rows), [{ value: 1 }, { value: 2 }]);

    const rejectedWrite = await execute('query', { sql: 'DELETE FROM items' }, config);
    assertFailed(rejectedWrite, /only accepts SELECT, WITH, or EXPLAIN/i);
    assert.deepEqual(JSON.parse(rejectedWrite.rows), []);
    assert.deepEqual(JSON.parse(rejectedWrite.columns), []);
    assert.equal(rejectedWrite.row_count, 0);
    assert.equal(rejectedWrite.truncated, false);
    assertFailed(await execute('query', { sql: 'SELECT 1; DELETE FROM items' }, config), /Only one SQL statement/);
    const quoted = await execute('query', { sql: "SELECT ';' AS marker, '--' AS comment_marker /* ; */;" }, config);
    assert.deepEqual(JSON.parse(quoted.rows), [{ marker: ';', comment_marker: '--' }]);
    assert.equal((await execute('query', { sql: 'SELECT COUNT(*) AS count FROM items' }, config)).row_count, 1);
  });
});

test('commits data transactions atomically and rolls back failures', async () => {
  await withProject(async ({ config }) => {
    await execute('schema', { sql: 'CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)' }, config);
    const result = await execute('transaction', {
      statements: JSON.stringify([
        { sql: 'INSERT INTO counters (name, value) VALUES (?, ?)', parameters: ['one', 1] },
        { sql: 'INSERT INTO counters (name, value) VALUES (?, ?)', parameters: ['two', 2] }
      ])
    }, config);
    assertSuccessful(result);
    assert.equal(result.statement_count, 2);
    assert.equal(result.changes, 2);

    const failedTransaction = await execute('transaction', {
      statements: JSON.stringify([
        { sql: 'INSERT INTO counters (name, value) VALUES (?, ?)', parameters: ['three', 3] },
        { sql: 'INSERT INTO missing_table (name) VALUES (?)', parameters: ['fail'] }
      ])
    }, config);
    assertFailed(failedTransaction, /no such table/i);
    assert.deepEqual(JSON.parse(failedTransaction.results), []);
    assert.equal(failedTransaction.statement_count, 0);
    assert.equal(failedTransaction.changes, 0);

    const count = await execute('query', { sql: 'SELECT COUNT(*) AS count FROM counters' }, config);
    assert.deepEqual(JSON.parse(count.rows), [{ count: 2 }]);
  });
});

test('rejects schema changes through the data write node', async () => {
  await withProject(async ({ config }) => {
    assertFailed(await execute('execute', { sql: 'CREATE TABLE forbidden (id INTEGER)' }, config), /only accepts INSERT, UPDATE, DELETE, or REPLACE/i);
    assertFailed(await execute('schema', { sql: 'PRAGMA user_version = 1' }, config), /only accepts CREATE, ALTER, or DROP/i);
    const tables = await execute('list-tables', {}, config);
    assertSuccessful(tables);
    assert.deepEqual(JSON.parse(tables.tables), []);
  });
});

test('serializes concurrent writes and persists the database across worker restarts', async () => {
  await withProject(async ({ projectDir, config }) => {
    await execute('schema', { sql: 'CREATE TABLE events (id INTEGER PRIMARY KEY, value TEXT)' }, config);
    await Promise.all(Array.from({ length: 20 }, (_, index) => execute('execute', {
      sql: 'INSERT INTO events (value) VALUES (?)',
      parameters: JSON.stringify([`event-${index}`])
    }, config)));
    await closeSqliteProject(projectDir);

    const result = await execute('query', { sql: 'SELECT COUNT(*) AS count FROM events' }, config);
    assert.deepEqual(JSON.parse(result.rows), [{ count: 20 }]);
  });
});

test('isolates databases by project and rejects path traversal and symlink files', async () => {
  await withProject(async ({ projectDir, config }) => {
    assertFailed(await execute('query', { sql: 'SELECT 1' }, { ...config, databaseFile: '../outside.sqlite' }), /simple .db/);
    const target = path.join(projectDir, 'target.sqlite');
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, path.join(projectDir, 'linked.sqlite'));
    assertFailed(await execute('query', { sql: 'SELECT 1' }, { ...config, databaseFile: 'linked.sqlite' }), /symbolic link/i);

    const otherProject = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-sqlite-other-'));
    try {
      await execute('schema', { sql: 'CREATE TABLE private_data (value TEXT)' }, config);
      const otherConfig = { ...config, __projectDir: otherProject };
      assert.deepEqual(JSON.parse((await execute('list-tables', {}, otherConfig)).tables), []);
    } finally {
      await closeSqliteProject(otherProject);
      fs.rmSync(otherProject, { recursive: true, force: true });
    }
  });
});

test('terminates expensive queries and recreates the worker for later requests', async () => {
  await withProject(async ({ config }) => {
    const impatientConfig = { ...config, timeoutMs: 500 };
    const timedOut = await execute('query', {
      sql: 'WITH RECURSIVE numbers(value) AS (VALUES(1) UNION ALL SELECT value + 1 FROM numbers) SELECT SUM(value) AS total FROM numbers'
    }, impatientConfig);
    assertFailed(timedOut, /exceeded its 500 ms timeout/i);

    const result = await execute('query', { sql: 'SELECT 42 AS value' }, config);
    assertSuccessful(result);
    assert.deepEqual(JSON.parse(result.rows), [{ value: 42 }]);
  });
});

test('returns an error status and safe outputs for every SQLite node', async () => {
  await withProject(async ({ config }) => {
    const invalidConfig = { ...config, databaseFile: '../outside.sqlite' };
    const cases = [
      ['query', { rows: '[]', columns: '[]', row_count: 0, truncated: false }],
      ['execute', { rows: '[]', row_count: 0, changes: 0 }],
      ['transaction', { results: '[]', statement_count: 0, changes: 0 }],
      ['schema', { changes: 0 }],
      ['list-tables', { tables: '[]', count: 0 }]
    ];

    for (const [node, expectedOutputs] of cases) {
      const result = await execute(node, {}, invalidConfig);
      assert.deepEqual(result, {
        ...expectedOutputs,
        error: {
          success: false,
          message: 'Database filename must be a simple .db, .sqlite, or .sqlite3 filename.'
        }
      });
    }
  });
});
