import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const MAX_SQL_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 1_048_576;
const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 500;
const MAX_TRANSACTION_STATEMENTS = 100;
const MAX_PARAMETERS = 1000;
const pools = new Map();
const ERROR_OUTPUTS = {
  query: { rows: '[]', columns: '[]', row_count: 0, truncated: false },
  execute: { rows: '[]', row_count: 0, changes: 0 },
  transaction: { results: '[]', statement_count: 0, changes: 0 },
  schema: { changes: 0 },
  'list-tables': { tables: '[]', count: 0 }
};
//
function boundedNumber(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.trunc(parsed))) : fallback;
}

function assertTextSize(text, label, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`${label} exceeds the ${maxBytes.toLocaleString()} byte limit.`);
}

function parseJson(value, label, maxBytes = MAX_JSON_BYTES) {
  const text = String(value ?? '').trim();
  assertTextSize(text, label, maxBytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} must contain valid JSON.`);
  }
}

function validateFilename(value) {
  const filename = String(value || 'arc.sqlite').trim();
  if (filename.length > 128
    || path.basename(filename) !== filename
    || filename.startsWith('.')
    || filename.includes('..')
    || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:db|sqlite|sqlite3)$/i.test(filename)) {
    throw new Error('Database filename must be a simple .db, .sqlite, or .sqlite3 filename.');
  }
  return filename;
}

function projectDirectory(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Project storage is unavailable for this SQLite operation.');
  try {
    return fs.realpathSync(value);
  } catch {
    throw new Error('The active project directory is unavailable.');
  }
}

function databaseFile(config) {
  const root = projectDirectory(config.__projectDir);
  const filename = validateFilename(config.databaseFile);
  const file = path.join(root, filename);
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Database path must be a regular file, not a symbolic link.');
    if (stat.size > MAX_DATABASE_BYTES) throw new Error('Database file exceeds the 64 MiB limit.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { root, filename, file };
}

function inspectSql(sql) {
  const text = String(sql ?? '').trim();
  assertTextSize(text, 'SQL statement', MAX_SQL_BYTES);
  if (!text) throw new Error('Enter a SQL statement.');

  let quote = '';
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (lineComment) {
      if (char === '\n' || char === '\r') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === quote) {
        if (next === quote) index += 1;
        else quote = '';
      } else if (char === ']' && quote === ']') {
        quote = '';
      }
      continue;
    }
    if (char === '-' && next === '-') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '[') {
      quote = ']';
      continue;
    }
    if (char === ';') {
      const remainder = text.slice(index + 1).replace(/(?:\s|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)*/g, '');
      if (remainder) throw new Error('Only one SQL statement is allowed per node.');
      break;
    }
  }

  let cursor = 0;
  while (cursor < text.length) {
    if (/\s/.test(text[cursor])) {
      cursor += 1;
      continue;
    }
    if (text.startsWith('--', cursor)) {
      const end = text.indexOf('\n', cursor + 2);
      cursor = end === -1 ? text.length : end + 1;
      continue;
    }
    if (text.startsWith('/*', cursor)) {
      const end = text.indexOf('*/', cursor + 2);
      if (end === -1) throw new Error('SQL contains an unclosed comment.');
      cursor = end + 2;
      continue;
    }
    break;
  }
  const keyword = /^[A-Za-z]+/.exec(text.slice(cursor))?.[0]?.toUpperCase();
  if (!keyword) throw new Error('SQL must start with a statement keyword.');
  return { text, keyword };
}

function parseParameters(value, label = 'Parameters') {
  if (value === undefined || value === null || value === '') return [];
  const parameters = typeof value === 'string' ? parseJson(value, label) : value;
  if (!Array.isArray(parameters) || parameters.length > MAX_PARAMETERS) {
    throw new Error(`${label} must be a JSON array with no more than ${MAX_PARAMETERS} values.`);
  }
  return parameters.map((item, index) => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (item && typeof item === 'object' && !Array.isArray(item)
      && Object.keys(item).length === 1 && typeof item.$blobBase64 === 'string') {
      const encoded = item.$blobBase64;
      if (encoded.length > Math.ceil(MAX_JSON_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
        throw new Error(`${label} value ${index + 1} has invalid base64 data.`);
      }
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length > MAX_JSON_BYTES || bytes.toString('base64') !== encoded) {
        throw new Error(`${label} value ${index + 1} exceeds the binary value limit.`);
      }
      return bytes;
    }
    throw new Error(`${label} values must be strings, numbers, booleans, null, or base64 blob objects.`);
  });
}

function toJsonValue(value) {
  if (value instanceof Uint8Array) return { $blobBase64: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJsonValue(item)]));
  }
  return value;
}

function assertJsonOutput(value, label = 'SQLite result') {
  const json = JSON.stringify(value);
  assertTextSize(json, label, MAX_JSON_BYTES);
  return json;
}

function readStatement(database, sql, parameters, maxRows) {
  const statement = database.prepare(sql);
  try {
    statement.bind(parameters);
    const columns = statement.getColumnNames();
    const rows = [];
    while (rows.length < maxRows && statement.step()) rows.push(toJsonValue(statement.getAsObject()));
    const truncated = rows.length === maxRows && statement.step();
    const rowsJson = assertJsonOutput(rows, 'SQLite query result');
    return {
      rows: rowsJson,
      columns: assertJsonOutput(columns, 'SQLite column list'),
      row_count: rows.length,
      truncated
    };
  } finally {
    statement.free();
  }
}

function executeStatement(database, sql, parameters) {
  const statement = database.prepare(sql);
  try {
    statement.bind(parameters);
    const columns = statement.getColumnNames();
    const rows = [];
    while (statement.step()) {
      if (rows.length === MAX_ROWS) throw new Error('Statement returned more than 500 rows. Reduce its RETURNING output.');
      rows.push(toJsonValue(statement.getAsObject()));
    }
    const rowsJson = assertJsonOutput(rows, 'SQLite statement result');
    return { rows: rowsJson, row_count: rows.length, columns };
  } finally {
    statement.free();
  }
}

function atomicWrite(databasePath, bytes) {
  let descriptor;
  let temporaryPath = '';
  try {
    const existing = fs.lstatSync(databasePath);
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('Database path must be a regular file, not a symbolic link.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    temporaryPath = path.join(path.dirname(databasePath), `.${path.basename(databasePath)}.${process.pid}.${randomUUID()}.tmp`);
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, databasePath);
  } catch {
    throw new Error('SQLite database could not be saved to the active project directory.');
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (temporaryPath) {
      try { fs.unlinkSync(temporaryPath); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

function openDatabase(SQL, databasePath) {
  let bytes;
  try {
    const stat = fs.lstatSync(databasePath);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Database path must be a regular file, not a symbolic link.');
    if (stat.size > MAX_DATABASE_BYTES) throw new Error('Database file exceeds the 64 MiB limit.');
    bytes = fs.readFileSync(databasePath);
  } catch (error) {
    if (error.code === 'ENOENT') return { database: new SQL.Database(), bytes: null };
    if (error.message.includes('64 MiB') || error.message.includes('symbolic link')) throw error;
    throw new Error('SQLite database file could not be read.');
  }
  if (bytes.length > MAX_DATABASE_BYTES) throw new Error('Database file exceeds the 64 MiB limit.');
  try {
    return { database: new SQL.Database(bytes), bytes: Uint8Array.from(bytes) };
  } catch {
    throw new Error('SQLite database file is invalid or corrupt.');
  }
}

function replaceDatabase(state) {
  state.database.close();
  state.database = state.savedBytes
    ? new state.SQL.Database(state.savedBytes)
    : new state.SQL.Database();
}

function runMutation(state, action) {
  state.database.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    state.database.exec('COMMIT');
    const bytes = state.database.export();
    if (bytes.length > MAX_DATABASE_BYTES) throw new Error('Database file would exceed the 64 MiB limit.');
    atomicWrite(state.databasePath, bytes);
    state.savedBytes = Uint8Array.from(bytes);
    return result;
  } catch (error) {
    try { state.database.exec('ROLLBACK'); } catch { replaceDatabase(state); }
    throw error;
  }
}

function runQuery(state, input) {
  const { text, keyword } = inspectSql(input.sql);
  if (!['SELECT', 'WITH', 'EXPLAIN'].includes(keyword)) {
    throw new Error('Query SQL only accepts SELECT, WITH, or EXPLAIN statements.');
  }
  const parameters = parseParameters(input.parameters);
  const maxRows = boundedNumber(input.max_rows, 100, 1, MAX_ROWS);
  state.database.exec('PRAGMA query_only = ON');
  try {
    return readStatement(state.database, text, parameters, maxRows);
  } finally {
    state.database.exec('PRAGMA query_only = OFF');
  }
}

function runExecute(state, input) {
  const { text, keyword } = inspectSql(input.sql);
  if (!['INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(keyword)) {
    throw new Error('Execute SQL only accepts INSERT, UPDATE, DELETE, or REPLACE statements.');
  }
  const parameters = parseParameters(input.parameters);
  return runMutation(state, () => {
    const result = executeStatement(state.database, text, parameters);
    return {
      rows: result.rows,
      row_count: result.row_count,
      changes: state.database.getRowsModified()
    };
  });
}

function runTransaction(state, input) {
  const statements = parseJson(input.statements, 'Transaction statements');
  if (!Array.isArray(statements) || !statements.length || statements.length > MAX_TRANSACTION_STATEMENTS) {
    throw new Error(`Transaction statements must contain 1 to ${MAX_TRANSACTION_STATEMENTS} items.`);
  }
  const prepared = statements.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).some((key) => !['sql', 'parameters'].includes(key))) {
      throw new Error(`Transaction item ${index + 1} must contain only sql and parameters.`);
    }
    const { text, keyword } = inspectSql(item.sql);
    if (!['INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(keyword)) {
      throw new Error(`Transaction item ${index + 1} must be an INSERT, UPDATE, DELETE, or REPLACE statement.`);
    }
    return { text, parameters: parseParameters(item.parameters, `Transaction item ${index + 1} parameters`) };
  });
  return runMutation(state, () => {
    const results = [];
    let changes = 0;
    for (const statement of prepared) {
      const result = executeStatement(state.database, statement.text, statement.parameters);
      changes += state.database.getRowsModified();
      results.push({ rows: JSON.parse(result.rows), row_count: result.row_count });
    }
    return {
      results: assertJsonOutput(results, 'SQLite transaction result'),
      statement_count: prepared.length,
      changes
    };
  });
}

function runSchema(state, input) {
  const { text, keyword } = inspectSql(input.sql);
  if (!['CREATE', 'ALTER', 'DROP'].includes(keyword)) {
    throw new Error('Schema SQL only accepts CREATE, ALTER, or DROP statements.');
  }
  return runMutation(state, () => {
    executeStatement(state.database, text, []);
    return { changes: 0 };
  });
}

function runListTables(state) {
  const result = readStatement(state.database,
    "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    [], MAX_ROWS);
  if (result.truncated) throw new Error('Table list exceeds the 500 entry limit.');
  const tables = JSON.parse(result.rows).map((row) => row.name);
  return { tables: assertJsonOutput(tables, 'SQLite table list'), count: tables.length };
}

async function initializeSqlite() {
  const imported = await import('sql.js');
  const initialize = imported.default || imported;
  const packageEntry = fileURLToPath(import.meta.resolve('sql.js'));
  return initialize({ locateFile: (filename) => path.join(path.dirname(packageEntry), filename) });
}

async function runWorker() {
  const projectDir = projectDirectory(workerData.projectDir);
  const filename = validateFilename(workerData.filename);
  const databasePath = path.join(projectDir, filename);
  const SQL = await initializeSqlite();
  const opened = openDatabase(SQL, databasePath);
  const state = {
    SQL,
    database: opened.database,
    databasePath,
    savedBytes: opened.bytes
  };
  parentPort.postMessage({ type: 'ready', ok: true });

  parentPort.on('message', ({ id, operation, input }) => {
    try {
      let output;
      if (operation === 'query') output = runQuery(state, input);
      else if (operation === 'execute') output = runExecute(state, input);
      else if (operation === 'transaction') output = runTransaction(state, input);
      else if (operation === 'schema') output = runSchema(state, input);
      else if (operation === 'list-tables') output = runListTables(state);
      else throw new Error('Unknown SQLite operation.');
      parentPort.postMessage({ id, ok: true, output });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, error: error instanceof Error ? error.message.slice(0, 400) : 'SQLite operation failed.' });
    }
  });
}

if (!isMainThread && workerData?.arcSqliteWorker === true) {
  runWorker().catch((error) => {
    parentPort.postMessage({
      type: 'ready',
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 400) : 'SQLite worker could not start.'
    });
  });
}

function rejectPool(pool, error) {
  if (pool.closed) return;
  pool.closed = true;
  if (pools.get(pool.key) === pool) pools.delete(pool.key);
  pool.readyReject?.(error);
  for (const pending of pool.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  pool.pending.clear();
  void pool.worker.terminate();
}

function createPool(projectDir, filename, timeoutMs) {
  const key = `${projectDir}\0${filename}`;
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { arcSqliteWorker: true, projectDir, filename }
  });
  const pool = {
    key,
    projectDir,
    timeoutMs,
    worker,
    sequence: 0,
    pending: new Map(),
    queue: Promise.resolve(),
    closed: false,
    ready: null,
    readyReject: null,
    readyResolve: null
  };
  pool.ready = new Promise((resolve, reject) => {
    pool.readyResolve = resolve;
    pool.readyReject = reject;
  });
  const startupTimer = setTimeout(() => rejectPool(pool, new Error('SQLite worker did not start within 15 seconds.')), 15000);
  worker.on('message', (message) => {
    if (message.type === 'ready') {
      clearTimeout(startupTimer);
      if (message.ok) pool.readyResolve();
      else rejectPool(pool, new Error(message.error || 'SQLite worker could not start.'));
      return;
    }
    const pending = pool.pending.get(message.id);
    if (!pending) return;
    pool.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.output);
    else pending.reject(new Error(message.error || 'SQLite operation failed.'));
  });
  worker.on('error', (error) => rejectPool(pool, new Error(`SQLite worker failed: ${error.message}`)));
  worker.on('exit', (code) => {
    clearTimeout(startupTimer);
    if (!pool.closed) rejectPool(pool, new Error(`SQLite worker stopped unexpectedly with code ${code}.`));
  });
  pools.set(key, pool);
  return pool;
}

function poolFor(config) {
  const { root, filename } = databaseFile(config);
  const timeoutMs = boundedNumber(config.timeoutMs, 5000, 500, 10000);
  const key = `${root}\0${filename}`;
  const current = pools.get(key);
  if (current && !current.closed && current.timeoutMs === timeoutMs) return current;
  if (current) rejectPool(current, new Error('SQLite settings changed while the database was in use.'));
  return createPool(root, filename, timeoutMs);
}

function request(pool, operation, input) {
  const task = pool.queue.then(async () => {
    await pool.ready;
    if (pool.closed) throw new Error('SQLite worker is no longer available. Retry the node.');
    const id = ++pool.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rejectPool(pool, new Error(`SQLite operation exceeded its ${pool.timeoutMs} ms timeout. A write may have completed if timeout occurred during file commit.`));
      }, pool.timeoutMs);
      pool.pending.set(id, { resolve, reject, timer });
      pool.worker.postMessage({ id, operation, input });
    });
  });
  pool.queue = task.catch(() => {});
  return task;
}

export async function executeSqliteNode(nodeType, input, config) {
  let operation;
  if (nodeType === 'arc.sqlite.query') operation = 'query';
  else if (nodeType === 'arc.sqlite.execute') operation = 'execute';
  else if (nodeType === 'arc.sqlite.transaction') operation = 'transaction';
  else if (nodeType === 'arc.sqlite.schema') operation = 'schema';
  else if (nodeType === 'arc.sqlite.list-tables') operation = 'list-tables';
  else throw new Error(`Unknown SQLite node “${nodeType}”.`);
  try {
    const pool = poolFor(config);
    const output = await request(pool, operation, input || {});
    return { ...output, error: { success: true, message: '' } };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 400) : 'SQLite operation failed.';
    return {
      ...ERROR_OUTPUTS[operation],
      error: { success: false, message }
    };
  }
}

export async function closeSqliteProject(projectDir) {
  if (typeof projectDir !== 'string' || !projectDir.trim()) return;
  let root = path.resolve(String(projectDir || ''));
  try { root = fs.realpathSync(root); } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('The active project directory could not be resolved during SQLite shutdown.');
  }
  const closing = [...pools.values()].filter((pool) => pool.projectDir === root);
  await Promise.all(closing.map(async (pool) => {
    await pool.queue;
    if (pool.closed) return;
    pool.closed = true;
    pools.delete(pool.key);
    await pool.worker.terminate();
  }));
}
