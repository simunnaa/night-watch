import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eventFingerprint, parse, stringify } from './domain.js';

export function openJournal(path = ':memory:') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 1000 });
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    db.exec('BEGIN IMMEDIATE');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version !== 0 && version !== 1 && version !== 2) {
      throw new Error('Unsupported Night Watch database version');
    }
    db.exec(
      'CREATE TABLE IF NOT EXISTS sessions (' +
      ' id TEXT PRIMARY KEY, next_seq INTEGER NOT NULL' +
      ') STRICT;' +
      'CREATE TABLE IF NOT EXISTS events (' +
      ' session_id TEXT NOT NULL REFERENCES sessions(id),' +
      ' seq INTEGER NOT NULL, fingerprint TEXT NOT NULL, request_json TEXT NOT NULL,' +
      ' status INTEGER NOT NULL, response_json TEXT NOT NULL, compiled_rules_json TEXT,' +
      ' PRIMARY KEY (session_id, seq)' +
      ') STRICT, WITHOUT ROWID;',
    );
    if (version === 1) {
      const oldEvents = db.prepare('SELECT session_id, seq, request_json FROM events').all();
      const updated = db.prepare('UPDATE events SET fingerprint = ? WHERE session_id = ? AND seq = ?');
      for (const row of oldEvents) {
        updated.run(eventFingerprint(parse(row.request_json)), row.session_id, row.seq);
      }
      db.exec('ALTER TABLE sessions DROP COLUMN policy;');
    }
    db.exec('PRAGMA user_version = 2; COMMIT;');
  } catch (error) {
    db.close();
    throw error;
  }

  const session = db.prepare('SELECT next_seq FROM sessions WHERE id = ?');
  const readEvent = db.prepare('SELECT fingerprint, status, response_json FROM events WHERE session_id = ? AND seq = ?');
  const history = db.prepare(
    'SELECT request_json, status, response_json, compiled_rules_json FROM events WHERE session_id = ? ORDER BY seq',
  );
  const insertSession = db.prepare('INSERT INTO sessions (id, next_seq) VALUES (?, 1)');
  const setCursor = db.prepare('UPDATE sessions SET next_seq = ? WHERE id = ? AND next_seq = ?');
  const insertEvent = db.prepare(
    'INSERT INTO events (session_id, seq, fingerprint, request_json, status, response_json, compiled_rules_json)' +
    ' VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  function advance(id, from, to) {
    if (setCursor.run(to, id, from).changes !== 1) throw new Error('The session cursor changed');
  }

  return {
    session: id => session.get(id),
    *history(id) {
      for (const record of history.iterate(id)) {
        yield {
          event: parse(record.request_json),
          result: { status: record.status, body: parse(record.response_json) },
          rules: record.compiled_rules_json === null ? null : restoreRules(record.compiled_rules_json),
        };
      }
    },
    read(id, seq) {
      const row = readEvent.get(id, seq);
      return row && { fingerprint: row.fingerprint, result: { status: row.status, body: parse(row.response_json) } };
    },
    advance,
    commit(event, fingerprint, result, rules) {
      const { session_id: id, seq } = event;
      const requestJson = stringify(event);
      const responseJson = stringify(result.body);
      const compiled = rules ? stringify({ ...rules, names: [...rules.names] }) : null;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (seq === 1) insertSession.run(id);
        insertEvent.run(id, seq, fingerprint, requestJson, result.status, responseJson, compiled);
        advance(id, seq, seq + 1);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}

function restoreRules(text) {
  const rules = parse(text);
  return { ...rules, names: new Set(rules.names) };
}
