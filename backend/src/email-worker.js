const { setTimeout: delay } = require('node:timers/promises');
const createMailer = require('./email');
const { readVerificationKey } = require('./verification-token');
const { readOrigin, prepareMessage } = require('./email-messages');

const maxAttempts = 3;
const smtpCodes = new Set([
  'EMAIL_INVALID_RECIPIENT', 'EMAIL_INVALID_MESSAGE', 'EMAIL_TEMPORARY_FAILURE', 'EMAIL_AUTH_FAILED',
  'EMAIL_TLS_FAILED', 'EMAIL_REJECTED', 'EMAIL_UNAVAILABLE', 'EMAIL_ACCEPTANCE_UNCONFIRMED',
]);
const lockLost = new Error('Email worker database lock lost.');
const logEvent = (event, details) => console.log(JSON.stringify({ event, ...details }));

async function requireLock(execute, name) {
  const [[lock]] = await execute('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS owned', [name]);
  if (!lock.owned) throw lockLost;
}

async function cleanup(execute, log) {
  const [expired] = await execute(`UPDATE EmailOutbox
    SET status = 'cancelled', payload = NULL, finished_at = UTC_TIMESTAMP(6), last_error_code = 'EXPIRED'
    WHERE status = 'pending' AND available_at <= UTC_TIMESTAMP(6) AND expires_at <= UTC_TIMESTAMP(6)
    ORDER BY available_at, id LIMIT 100`);
  const [tokens] = await execute('DELETE FROM EmailVerificationTokens WHERE expires_at <= UTC_TIMESTAMP(6) LIMIT 100');
  const [retained] = await execute(`DELETE FROM EmailOutbox WHERE status IN ('accepted', 'failed', 'cancelled')
    AND finished_at <= UTC_TIMESTAMP(6) - INTERVAL 14 DAY LIMIT 100`);
  if (expired.affectedRows || tokens.affectedRows || retained.affectedRows) log('email_worker_cleanup', {
    cancelled_expired: expired.affectedRows, deleted_tokens: tokens.affectedRows, deleted_jobs: retained.affectedRows,
  });
}

async function nextJob(execute) {
  const [[job]] = await execute(`SELECT CAST(id AS CHAR) AS id, user_id, email_type, dedupe_key,
      CAST(payload AS CHAR) AS payload, attempt_count, expires_at <= UTC_TIMESTAMP(6) AS expired
    FROM EmailOutbox WHERE status = 'pending' AND available_at <= UTC_TIMESTAMP(6)
    ORDER BY available_at, EmailOutbox.id LIMIT 1`);
  return job;
}

async function finish(execute, job, status, code, log) {
  const [result] = await execute(`UPDATE EmailOutbox SET status = ?, payload = NULL,
    finished_at = UTC_TIMESTAMP(6), last_error_code = ? WHERE id = CAST(? AS UNSIGNED) AND status = 'pending'`,
  [status, code, job.id]);
  if (result.affectedRows) log(`email_job_${status}`, { job_id: job.id, email_type: job.email_type, code });
}

async function processJob(execute, job, settings, signal, log) {
  if (job.expired) return finish(execute, job, 'cancelled', 'EXPIRED', log);
  if (job.attempt_count >= maxAttempts) return finish(execute, job, 'failed', 'ATTEMPTS_EXHAUSTED', log);
  const { message, cancellation, failure } = await prepareMessage(execute, job, settings);
  if (signal.aborted) return;
  if (cancellation) return finish(execute, job, 'cancelled', cancellation, log);
  if (failure) return finish(execute, job, 'failed', failure, log);

  // Persist the attempt and the recovery time before SMTP. Each statement autocommits.
  const [reserved] = await execute(`UPDATE EmailOutbox SET attempt_count = attempt_count + 1,
    available_at = LEAST(expires_at, UTC_TIMESTAMP(6) + INTERVAL 5 MINUTE)
    WHERE id = CAST(? AS UNSIGNED) AND status = 'pending' AND expires_at > UTC_TIMESTAMP(6) AND attempt_count = ?`,
  [job.id, job.attempt_count]);
  if (!reserved.affectedRows || signal.aborted) return;
  const [[state]] = await execute(`SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS owned,
    EXISTS (SELECT 1 FROM EmailOutbox WHERE id = CAST(? AS UNSIGNED) AND status = 'pending'
      AND expires_at > UTC_TIMESTAMP(6)) AS sendable`, [settings.lockName, job.id]);
  if (!state.owned) throw lockLost;
  if (!state.sendable || signal.aborted) return;

  let outcome;
  let error;
  try { outcome = await settings.mailer.send(message); } catch (failure) { error = failure; }
  if (signal.aborted && signal.reason === lockLost) throw lockLost;
  await requireLock(execute, settings.lockName);
  if (outcome?.status === 'accepted') return finish(execute, job, 'accepted', null, log);

  const known = smtpCodes.has(error?.code);
  const code = known ? error.code : 'EMAIL_SEND_FAILED';
  if (!known || error.retryable !== true || job.attempt_count + 1 >= maxAttempts) {
    return finish(execute, job, 'failed', code, log);
  }
  const [result] = await execute(`UPDATE EmailOutbox SET last_error_code = ?
    WHERE id = CAST(? AS UNSIGNED) AND status = 'pending'`, [code, job.id]);
  if (result.affectedRows) log('email_job_retry', { job_id: job.id, email_type: job.email_type, attempt: job.attempt_count + 1, code });
}

async function runWorker(pool, settings, { signal, pollMs = 5000, log = logEvent } = {}) {
  let connection;
  let acquired = false;
  const lost = new AbortController();
  const stop = signal ? AbortSignal.any([lost.signal, signal]) : lost.signal;
  const connectionLost = () => lost.abort(lockLost);
  const execute = (sql, params = []) => connection.execute({ sql, timeout: 5000 }, params);
  try {
    connection = await pool.getConnection();
    connection.on('error', connectionLost);
    connection.on('end', connectionLost);
    if (stop.aborted) return;
    const [[lock]] = await execute('SELECT GET_LOCK(?, 0) AS acquired', [settings.lockName]);
    if (lock.acquired === 0) { log('email_worker_lock_busy'); return; }
    if (lock.acquired !== 1) throw lockLost;
    acquired = true;
    log('email_worker_started', { email_enabled: settings.enabled });

    let nextCleanup = 0;
    while (!stop.aborted) {
      await requireLock(execute, settings.lockName);
      if (stop.aborted) break;
      if (performance.now() >= nextCleanup) {
        await cleanup(execute, log);
        nextCleanup = performance.now() + 60000;
      }
      if (settings.enabled && !stop.aborted) {
        const job = await nextJob(execute);
        if (job && !stop.aborted) {
          await processJob(execute, job, settings, stop, log);
          continue;
        }
      }
      if (!stop.aborted) {
        try { await delay(pollMs, undefined, { signal: stop }); }
        catch (error) { if (error.name !== 'AbortError') throw error; }
      }
    }
    if (lost.signal.aborted) throw lockLost;
  } catch (error) {
    if (error === lockLost) lost.abort(lockLost);
    log('email_worker_database_error', { code: lost.signal.aborted ? 'DATABASE_LOCK_LOST' : 'DATABASE_OPERATION_FAILED' });
    throw error;
  } finally {
    if (connection) {
      if (acquired && !lost.signal.aborted) {
        try { await execute('SELECT RELEASE_LOCK(?)', [settings.lockName]); }
        catch { log('email_worker_database_error', { code: 'DATABASE_RELEASE_FAILED' }); }
      }
      connection.destroy();
      connection.off('error', connectionLost);
      connection.off('end', connectionLost);
    }
    log('email_worker_stopped');
  }
}

async function main() {
  const controller = new AbortController();
  let deadline;
  const shutdown = () => {
    if (controller.signal.aborted) return;
    logEvent('email_worker_shutdown_requested');
    deadline = setTimeout(() => {
      logEvent('email_worker_shutdown_timeout');
      process.exit(1);
    }, 60000).unref();
    controller.abort();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  let pool;
  try {
    const env = process.env;
    const key = readVerificationKey(env);
    const origin = key ? readOrigin(env) : null;
    const mailer = createMailer(env);
    pool = require('./db');
    await runWorker(pool, { key, origin, mailer, enabled: Boolean(key), lockName: `njit:email-worker:${env.DB_NAME}` },
      { signal: controller.signal });
  } catch {
    if (!pool) logEvent('email_worker_configuration_error');
    process.exitCode = 1;
  } finally {
    try { if (pool) await pool.end(); }
    catch { logEvent('email_worker_database_error', { code: 'DATABASE_CLOSE_FAILED' }); process.exitCode = 1; }
    clearTimeout(deadline);
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
  }
}

module.exports = { runWorker };
if (require.main === module) void main();
