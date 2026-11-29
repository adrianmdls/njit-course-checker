const { isIP } = require('node:net');
const nodemailer = require('nodemailer');

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const localPart = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;

function isHostname(value) {
  return typeof value === 'string' && value.length <= 253 && value.split('.').every(label => dnsLabel.test(label));
}

function isMailbox(value) {
  if (typeof value !== 'string' || value.length > 254) return false;
  const [local, domain, extra] = value.split('@');
  return extra === undefined && local.length <= 64 && localPart.test(local) && isHostname(domain);
}

function readConfig(env) {
  const enabled = env.EMAIL_ENABLED ?? 'false';
  if (enabled === 'false') return { enabled: false };
  if (enabled !== 'true') throw new Error('EMAIL_ENABLED must be true or false.');

  const { EMAIL_FROM: from, SMTP_HOST: host, SMTP_PORT: port, SMTP_TLS_MODE: mode,
    SMTP_USER: user, SMTP_PASSWORD: pass } = env;
  if (!isMailbox(from)) throw new Error('EMAIL_FROM must be a single bare email address.');
  const hostIsIP = isIP(host);
  if (!isHostname(host) && !hostIsIP) throw new Error('SMTP_HOST must be a hostname or IP address.');
  const portNumber = Number(port);
  if (!/^\d+$/.test(port ?? '') || portNumber < 1 || portNumber > 65535) {
    throw new Error('SMTP_PORT must be an integer between 1 and 65535.');
  }
  if (!['none', 'starttls', 'implicit'].includes(mode)) {
    throw new Error('SMTP_TLS_MODE must be none, starttls, or implicit.');
  }
  if (Boolean(user) !== Boolean(pass) || (user && (!user.trim() || !pass.trim()))) {
    throw new Error('SMTP_USER and SMTP_PASSWORD must be set together or both omitted.');
  }
  if (mode === 'none' && (user || env.APP_ENV !== 'development')) {
    throw new Error('Plaintext SMTP requires APP_ENV=development and no SMTP credentials.');
  }
  if (mode !== 'none' && hostIsIP) throw new Error('SMTP_HOST must be a DNS hostname when using TLS.');

  return { enabled: true, from, host, port: portNumber, mode, auth: user ? { user, pass } : undefined };
}

function emailError(code, message, retryable) {
  return Object.assign(new Error(message), { code, retryable });
}

function smtpFailure(error) {
  const status = error?.responseCode;
  if (Number.isInteger(status) && ((status >= 400 && status < 500) || status === 503)) {
    return emailError('EMAIL_TEMPORARY_FAILURE', 'Email provider returned a temporary failure.', true);
  }
  if (['EAUTH', 'ENOAUTH'].includes(error?.code)) {
    return emailError('EMAIL_AUTH_FAILED', 'Email transport authentication failed.', false);
  }
  const permanentResponse = Number.isInteger(status) && status >= 500 && status < 600;
  const socketCode = error?.originalCode ?? error?.code ?? '';
  const certificateFailure = /CERT|^UNABLE_TO_VERIFY_LEAF_SIGNATURE$/.test(socketCode);
  if (error?.code === 'ETLS' || certificateFailure) {
    return emailError('EMAIL_TLS_FAILED', 'Email transport TLS negotiation failed.', !(certificateFailure || permanentResponse));
  }
  if (permanentResponse || error?.code === 'EENVELOPE') {
    return emailError('EMAIL_REJECTED', 'Email provider rejected the request.', false);
  }
  return emailError('EMAIL_UNAVAILABLE', 'Email transport request failed.', true);
}

// Create one mailer at the sending process entry point and reuse it for each job.
module.exports = function createMailer(env = process.env) {
  const { enabled, from, host, port, mode, auth } = readConfig(env);
  const transport = enabled ? nodemailer.createTransport({
    host, port, auth,
    secure: mode === 'implicit',
    requireTLS: mode === 'starttls',
    ignoreTLS: mode === 'none',
    opportunisticTLS: false,
    ...(mode !== 'none' && { tls: { servername: host, rejectUnauthorized: true, minVersion: 'TLSv1.2' } }),
    pool: false,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
    transactionLog: false,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 30000,
  }) : null;

  return {
    async send(message) {
      if (!transport) return { status: 'disabled' };

      const { to, subject, text, html } = message ?? {};
      if (!isMailbox(to)) {
        throw emailError('EMAIL_INVALID_RECIPIENT', 'Email requires a single bare recipient address.', false);
      }
      if (typeof subject !== 'string' || /[\r\n]/.test(subject) || typeof text !== 'string' ||
          (html !== undefined && typeof html !== 'string')) {
        throw emailError('EMAIL_INVALID_MESSAGE', 'Email requires a single-line subject and string message bodies.', false);
      }

      let result;
      try {
        result = await transport.sendMail({ from, to, subject, text, html });
      } catch (error) {
        throw smtpFailure(error);
      }
      if (!Array.isArray(result?.accepted) || result.accepted.length !== 1) {
        throw emailError('EMAIL_ACCEPTANCE_UNCONFIRMED', 'Email provider did not confirm acceptance.', true);
      }
      return { status: 'accepted' };
    },

    async verify() {
      if (!transport) return { status: 'disabled' };

      try {
        await transport.verify();
      } catch (error) {
        throw smtpFailure(error);
      }
      return { status: 'verified' };
    },
  };
};
