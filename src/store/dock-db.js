import { DatabaseSync } from 'node:sqlite';
import { canonical, hash, reject } from '../checks.js';
import { SCHEMA } from './schema.js';

export class DockDb {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.commands = new Map();
    try {
      this.db.exec('PRAGMA busy_timeout=4000; PRAGMA foreign_keys=ON;');
      this.write(() => {
        const version = this.db.prepare('PRAGMA user_version').get().user_version;
        if (!version) {
          this.db.exec(SCHEMA + 'PRAGMA user_version=1;');
        } else if (version !== 1) {
          reject('database-version', 'database schema version is unsupported', 500);
        }
      });
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  statement(sql) {
    if (!this.commands.has(sql)) {
      this.commands.set(sql, this.db.prepare(sql));
    }
    return this.commands.get(sql);
  }

  get(sql, ...args) {
    return this.statement(sql).get(...args);
  }

  all(sql, ...args) {
    return this.statement(sql).all(...args);
  }

  run(sql, ...args) {
    return this.statement(sql).run(...args);
  }

  transaction(begin, callback) {
    this.db.exec(begin);
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  write(callback) {
    return this.transaction('BEGIN IMMEDIATE', callback);
  }

  read(callback) {
    return this.transaction('BEGIN', callback);
  }

  once(kind, key, input, apply) {
    const fingerprint = hash(canonical(input));
    const previous = this.get('SELECT * FROM operations WHERE id = ?', key);
    if (previous) {
      if (previous.fingerprint !== fingerprint || previous.kind !== kind) {
        reject('operation-conflict', 'operation id already identifies a different action', 409);
      }
      return { duplicate: true, result: JSON.parse(previous.reply) };
    }
    const result = apply();
    this.run('INSERT INTO operations(id, kind, fingerprint, reply) VALUES (?,?,?,?)',
      key, kind, fingerprint, canonical(result));
    return { duplicate: false, result };
  }

  record(at, kind, route, trip, details) {
    this.run('INSERT INTO journal(at, route, trip, kind, payload) VALUES (?,?,?,?,?)',
      at, route, trip, kind, canonical(details));
  }

  close() {
    this.commands.clear();
    this.db.close();
  }
}

