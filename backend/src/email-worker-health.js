const { createServer } = require('node:http');

const staleAfterMs = 65000;
const checkIntervalMs = 15000;
const transportFailures = new Set(['EMAIL_UNAVAILABLE', 'EMAIL_AUTH_FAILED', 'EMAIL_TLS_FAILED']);

function createWorkerHealth(enabled, mailer, log, now = () => performance.now()) {
  let lastProgress = -Infinity;
  let nextCheck = 0;
  let smtpReady = false;
  let transportChecked = false;
  let checking;
  let sendObservation = 0;
  let stopping = false;

  function setTransport(ready) {
    if (stopping) return;
    if (!transportChecked || ready !== smtpReady) log(ready ? 'email_smtp_ready' : 'email_smtp_unavailable');
    smtpReady = ready;
    transportChecked = true;
  }

  const workerStatus = () => stopping ? 'stopping' : now() - lastProgress > staleAfterMs ? 'unavailable' : 'live';
  return {
    progress() { lastProgress = now(); },
    poll() {
      if (!enabled || stopping || checking || now() < nextCheck) return;
      const observation = sendObservation;
      const record = ready => {
        if (observation === sendObservation) setTransport(ready);
      };
      checking = Promise.resolve().then(() => mailer.verify())
        .then(result => record(result?.status === 'verified'), () => record(false))
        .finally(() => {
          checking = undefined;
          nextCheck = now() + checkIntervalMs;
        });
    },
    observeSend(outcome, error) {
      if (outcome?.status === 'accepted' || transportFailures.has(error?.code)) {
        ++sendObservation;
        setTransport(outcome?.status === 'accepted');
      }
    },
    stop() { stopping = true; },
    pendingProbe() { return checking; },
    liveness() { return { status: workerStatus() }; },
    snapshot() {
      const status = workerStatus();
      return { status: status !== 'live' ? status : !enabled ? 'disabled' : smtpReady ? 'ready' : 'smtp_unavailable' };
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
    if (req.method !== 'GET' || !['/health', '/live'].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    const body = req.url === '/live' ? health.liveness() : health.snapshot();
    res.writeHead(['ready', 'disabled', 'live'].includes(body.status) ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}

module.exports = { createWorkerHealth, startWorkerHealthServer };
