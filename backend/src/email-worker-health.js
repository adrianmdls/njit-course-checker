const { createServer } = require('node:http');

const staleAfterMs = 65000;
const checkIntervalMs = 15000;
const transportFailures = new Set(['EMAIL_UNAVAILABLE', 'EMAIL_AUTH_FAILED', 'EMAIL_TLS_FAILED']);

function createWorkerHealth(enabled, mailer, log) {
  let lastProgress = -Infinity;
  let nextCheck = 0;
  let smtpReady = false;
  let transportChecked = false;
  let stopping = false;
  let queue = { pending: 0, failed: 0 };

  function setTransport(ready) {
    if (!transportChecked || ready !== smtpReady) log(ready ? 'email_smtp_ready' : 'email_smtp_unavailable');
    smtpReady = ready;
    transportChecked = true;
  }

  return {
    async poll(execute) {
      if (performance.now() >= nextCheck) {
        const [counts] = await execute("SELECT status, COUNT(*) AS total FROM EmailOutbox WHERE status IN ('pending', 'failed') GROUP BY status");
        queue = { pending: 0, failed: 0 };
        for (const { status, total } of counts) queue[status] = Number(total);
        if (enabled) {
          try { setTransport((await mailer.verify()).status === 'verified'); }
          catch { setTransport(false); }
        }
        nextCheck = performance.now() + checkIntervalMs;
      }
      lastProgress = performance.now();
    },
    observeSend(outcome, error) {
      if (outcome?.status === 'accepted') setTransport(true);
      else if (transportFailures.has(error?.code)) setTransport(false);
    },
    stop() { stopping = true; },
    snapshot() {
      const status = stopping ? 'stopping' : performance.now() - lastProgress > staleAfterMs ? 'unavailable'
        : !enabled ? 'disabled' : smtpReady ? 'ready' : 'smtp_unavailable';
      return { status, queue };
    },
  };
}

async function startWorkerHealthServer(health, env) {
  const host = env.EMAIL_WORKER_HEALTH_HOST || '127.0.0.1';
  const port = Number(env.EMAIL_WORKER_HEALTH_PORT ?? '3001');
  if (!/^\d+$/.test(env.EMAIL_WORKER_HEALTH_PORT ?? '3001') || port < 1 || port > 65535) {
    throw new Error('Set EMAIL_WORKER_HEALTH_PORT to a valid TCP port.');
  }
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' || req.url !== '/health') {
      res.writeHead(404).end();
      return;
    }
    const body = health.snapshot();
    res.writeHead(['ready', 'disabled'].includes(body.status) ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}

module.exports = { createWorkerHealth, startWorkerHealthServer };
