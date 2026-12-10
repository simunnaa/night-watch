import { performance } from 'node:perf_hooks';
import { createCompiler } from './compiler.js';
import { eventFingerprint } from './domain.js';
import { openJournal } from './journal.js';
import { createLedger, processEvent, remember, replayCommitted } from './ledger.js';
import { prepareRules } from './rules.js';
import { validate, validateAccounts } from './validation.js';

const issue = (status, error) => ({ status, body: { error } });
const ok = body => ({ status: 200, body });
const expired = () => issue(503, 'DECISION_TIMEOUT');
const unavailable = () => issue(503, 'SESSION_UNAVAILABLE');

function sourceRules(event) {
  if (event.type === 'SESSION_START') return event.config.rules;
  if (event.type === 'RULES_UPDATE') return event.rules;
  return null;
}

function newSession(id, config, next = 1) {
  return {
    id, next,
    ledger: createLedger(config),
    gapTimeout: config.gap_timeout_ms,
    pending: new Map(),
    timer: null,
    running: false,
    ruleset: null,
  };
}

function restore(journal, id) {
  const stored = journal.session(id);
  if (!stored) return null;
  let session;
  for (const { event, result, rules } of journal.history(id)) {
    session ??= newSession(id, event.config, stored.next_seq);
    if (rules) session.ruleset = rules;
    replayCommitted(session.ledger, event, result);
  }
  return session;
}

function findGap(session) {
  let earliest = Infinity;
  let closest = Infinity;
  for (const waiting of session.pending.values()) {
    earliest = Math.min(earliest, waiting.arrived);
    closest = Math.min(closest, waiting.event.seq);
  }
  return { closest, remaining: earliest + session.gapTimeout - performance.now() };
}

export function createDecider({
  compiler = createCompiler(),
  dbPath = ':memory:', journal = openJournal(dbPath), requestBudgetMs = 7500,
  onError = error => console.error('Night Watch could not commit a decision:', error.message),
} = {}) {
  const sessions = new Map();
  let closed = false;

  function finish(session, entry, response) {
    if (session.pending.get(entry.event.seq) !== entry) return;
    clearTimeout(entry.expiration);
    session.pending.delete(entry.event.seq);
    entry.resolve(response);
  }

  function discard(session) {
    clearTimeout(session.timer);
    sessions.delete(session.id);
    for (const entry of session.pending.values()) finish(session, entry, unavailable());
  }

  function apply(session, event, compilation) {
    let installed = null;
    if (compilation) {
      if (compilation.failed) {
        if (event.type === 'SESSION_START') {
          installed = prepareRules(event.config.rules);
          session.ruleset = installed;
        }
        remember(session.ledger, event);
        return { result: issue(422, 'COMPILATION_FAILED'), installed };
      }
      installed = compilation.ruleset;
      session.ruleset = installed;
    }
    return {
      result: ok(processEvent(session.ledger, event, session.ruleset)),
      installed,
    };
  }

  async function drain(session) {
    if (closed || session.running) return;
    session.running = true;
    clearTimeout(session.timer);
    session.timer = null;
    try {
      while (!closed && session.pending.size) {
        const entry = session.pending.get(session.next);
        if (!entry) {
          // The start must be committed before later requests can take a turn.
          if (session.next === 1) {
            discard(session);
            return;
          }
          const { closest, remaining } = findGap(session);
          if (remaining > 0) {
            session.timer = setTimeout(() => void drain(session), Math.ceil(remaining));
            return;
          }
          journal.advance(session.id, session.next, closest);
          session.next = closest;
          continue;
        }
        const compilation = entry.compilation
          ? await Promise.race([entry.compilation, entry.promise])
          : null;
        if (closed || session.pending.get(entry.event.seq) !== entry) continue;
        if (performance.now() >= entry.deadline) {
          finish(session, entry, expired());
          continue;
        }
        const { result, installed } = apply(session, entry.event, compilation);
        journal.commit(entry.event, entry.fingerprint, result, installed);
        session.next++;
        finish(session, entry, result);
      }
      if (session.next === 1) discard(session);
    } catch (error) {
      discard(session);
      onError(error);
    } finally {
      session.running = false;
    }
  }

  function decide(raw) {
    if (closed) return unavailable();
    let event;
    try {
      event = validate(raw);
    } catch (error) {
      return issue(400, error.message);
    }

    let session = sessions.get(event.session_id) ?? restore(journal, event.session_id);
    if (!session) {
      if (event.type !== 'SESSION_START') return issue(400, 'UNKNOWN_SESSION');
      session = newSession(event.session_id, event.config);
    }
    sessions.set(event.session_id, session);

    try {
      validateAccounts(event, session.ledger.accounts);
    } catch (error) {
      return issue(400, error.message);
    }

    const fingerprint = eventFingerprint(event);
    const existing = event.seq < session.next ? journal.read(event.session_id, event.seq) : session.pending.get(event.seq);
    if (existing) {
      return existing.fingerprint === fingerprint ? existing.result ?? existing.promise : issue(409, 'PAYLOAD_MISMATCH');
    }
    if (event.seq < session.next) return issue(409, 'STALE_SEQ');

    const rules = sourceRules(event);
    const compilation = rules ? Promise.resolve().then(() => compiler(rules))
      .then(ruleset => ({ ruleset }), () => ({ failed: true })) : null;
    const { promise, resolve } = Promise.withResolvers();
    const arrived = performance.now();
    const entry = {
      event, fingerprint, arrived, compilation, promise, resolve,
      deadline: arrived + requestBudgetMs,
      expiration: setTimeout(() => {
        finish(session, entry, expired());
        void drain(session);
      }, requestBudgetMs),
    };
    session.pending.set(event.seq, entry);
    void drain(session);
    return promise;
  }

  decide.close = () => {
    if (closed) return;
    closed = true;
    for (const session of sessions.values()) discard(session);
    journal.close();
  };
  return decide;
}
