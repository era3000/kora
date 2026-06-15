/**
 * Worker thread that owns the SQLite connection.
 * Receives {id, method, sql, params} messages, executes the query,
 * and posts {id, result} or {id, error} back.
 */

import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

interface Request {
  id: number;
  method: 'run' | 'get' | 'all' | 'exec' | 'close';
  sql: string;
  params: unknown[];
}

const db = new Database(workerData.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

parentPort!.on('message', (msg: Request) => {
  try {
    let result: unknown;
    switch (msg.method) {
      case 'run': {
        const r = db.prepare(msg.sql).run(...msg.params);
        result = { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) };
        break;
      }
      case 'get':
        result = db.prepare(msg.sql).get(...msg.params);
        break;
      case 'all':
        result = db.prepare(msg.sql).all(...msg.params);
        break;
      case 'exec':
        db.exec(msg.sql);
        result = undefined;
        break;
      case 'close':
        try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ok */ }
        db.close();
        result = undefined;
        break;
    }
    parentPort!.postMessage({ id: msg.id, result });
  } catch (err) {
    parentPort!.postMessage({ id: msg.id, error: (err as Error).message });
  }
});
