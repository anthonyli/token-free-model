import { closeSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readPrivateSettings } from './desktop-settings.js';

const legacy = 'requests.local.json';
const pageSize = 50;
const maxName = 600;
const statuses = new Set(['completed', 'failed', 'stream_failed', 'cancelled']);
const columns = 'at,requestedModel,model,attempts,status,durationMs,inputTokens,outputTokens';
const fields = columns.split(',');
const values = fields.map(() => '?').join(',');

function validate({ at, requestedModel, model, attempts, status, durationMs, inputTokens, outputTokens }) {
  if (!Number.isSafeInteger(at) || at < 0 || at > 8.64e15 ||
      typeof requestedModel !== 'string' || requestedModel.length > maxName ||
      (model != null && (typeof model !== 'string' || model.length > maxName)) ||
      !Number.isSafeInteger(attempts) || attempts < 0 ||
      (status !== 'pending' && (!statuses.has(status) || !Number.isSafeInteger(durationMs) || durationMs < 0))) throw new Error();
  const row = { at, requestedModel, attempts, status };
  if (model != null) row.model = model;
  if (status !== 'pending') row.durationMs = durationMs;
  if (Number.isSafeInteger(inputTokens) && inputTokens >= 0) row.inputTokens = inputTokens;
  if (Number.isSafeInteger(outputTokens) && outputTokens >= 0) row.outputTokens = outputTokens;
  return row;
}

function store(db, record) {
  db.prepare('INSERT INTO requests ('+columns+') VALUES ('+values+')').run(...fields.map(key=>record[key] ?? null));
}

function openDatabase(dir) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  let file = ':memory:';
  if (dir) {
    mkdirSync(dir, { recursive:true, mode:0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error();
    file = join(dir, 'requests.sqlite');
    const info = lstatSync(file, { throwIfNoEntry:false });
    if (!info) closeSync(openSync(file,'wx',0o600));
    else if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error();
  }
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=250;
      PRAGMA trusted_schema=OFF;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS requests (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, requestedModel TEXT NOT NULL, model TEXT,
        attempts INTEGER NOT NULL, status TEXT NOT NULL, durationMs INTEGER NOT NULL,
        inputTokens INTEGER, outputTokens INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS request_time ON requests(at);
      CREATE TEMP TABLE live AS SELECT * FROM requests WHERE 0;
      CREATE TEMP VIEW history AS SELECT * FROM requests UNION ALL SELECT * FROM live;`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Mark the import in the same transaction so a restart between commit and
// removal of the old file never duplicates requests or undoes a later clear.
function migrate(db, dir) {
  const path = join(dir, legacy);
  const info = lstatSync(path, {throwIfNoEntry:false});
  if (!info) return;
  if (!info.isFile()) throw new Error();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA user_version').get().user_version) {
      const data = readPrivateSettings(dir, legacy);
      if (data.version !== 1 || !Array.isArray(data.requests)) throw new Error();
      for (const row of data.requests.reverse()) store(db, validate(row));
      db.exec('PRAGMA user_version=1');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  unlinkSync(path);
}

export function createRequestHistory(dir, changed) {
  let db, warning, temporary = false;
  try {
    db = openDatabase(dir);
    migrate(db, dir);
  } catch {
    db?.close();
    db = openDatabase();
    temporary = true;
    warning = '无法读取本机请求记录。新请求仅在本次运行中保留，请检查文件格式和权限。';
  }

  let revision = 0;
  const live = new Set();
  let hasRequests = !!db.prepare('SELECT 1 FROM requests LIMIT 1').get();
  function update() {
    revision++;
    changed();
  }
  function track(requestedModel) {
    const started = performance.now();
    const record = { at: Date.now(), status: 'pending', attempts: 0,
      requestedModel: typeof requestedModel === 'string' ? requestedModel.slice(0, maxName) : '' };
    live.add(record);
    hasRequests = true;
    update();
    return {
      attempt(model, attempts) {
        record.model = model.slice(0, maxName);
        record.attempts = attempts;
        delete record.inputTokens;
        delete record.outputTokens;
        update();
      },
      usage(inputTokens, outputTokens) {
        if (inputTokens !== undefined) record.inputTokens = inputTokens;
        if (outputTokens !== undefined) record.outputTokens = outputTokens;
      },
      finish(status) {
        if (!live.has(record)) return;
        record.status = status;
        record.durationMs = Math.round(performance.now() - started);
        try {
          store(db, record);
          live.delete(record);
        } catch {
          warning = '部分请求记录未能保存到本机，请检查配置目录权限和磁盘空间。';
        }
        update();
      },
    };
  }

  function query(from = 0, until = 8640000000000000, page = 1) {
    if (![from,until,page].every(Number.isSafeInteger) || from<0 || until<=from || page<1) throw new Error();
    // Pending calls never go to disk. Include them in the same range and
    // ordering as completed calls, even when requests finish out of order.
    db.exec('DELETE FROM live');
    if (live.size) {
      const add = db.prepare('INSERT INTO live (id,'+columns+') VALUES (?,'+values+')');
      let id = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM requests').get().id;
      for (const row of live) add.run(++id,...fields.map(key=>row[key] ?? null));
    }
    const groups = db.prepare(`SELECT model, COUNT(*) AS count,
      SUM(status!='pending') AS ended, SUM(status='completed') AS success,
      TOTAL(durationMs) AS ms,
      SUM(CASE WHEN status!='pending' THEN inputTokens END) AS inputTokens,
      SUM(CASE WHEN status!='pending' THEN outputTokens END) AS outputTokens
      FROM history WHERE at>=? AND at<? GROUP BY model ORDER BY count DESC, MAX(at) DESC, model`).all(from,until);
    const count = groups.reduce((sum, group) => sum + group.count, 0);
    const pages = Math.max(1, Math.ceil(count/pageSize));
    page = Math.min(page, pages);
    const requests = db.prepare('SELECT '+columns+' FROM history WHERE at>=? AND at<? ORDER BY at DESC,id DESC LIMIT ? OFFSET ?')
      .all(from,until,pageSize,(page-1)*pageSize).map(validate);
    return { requests, groups, count, page, pages };
  }

  return {
    track, query,
    snapshot: () => ({ requestRevision: revision, hasRequests, requestHistoryWarning: warning }),
    clear() {
      const target = temporary ? openDatabase(dir) : db;
      try {
        const path = join(dir, legacy);
        const info = lstatSync(path, {throwIfNoEntry:false});
        if (info && !info.isFile()) throw new Error();
        if (info) unlinkSync(path);
        target.exec('DELETE FROM requests; DELETE FROM live');
      } catch (error) {
        if (temporary) target.close();
        throw error;
      }
      if (temporary) db.close();
      db = target;
      temporary = false;
      live.clear();
      hasRequests = false;
      warning = undefined;
      update();
    },
    close: () => db.close(),
  };
}
