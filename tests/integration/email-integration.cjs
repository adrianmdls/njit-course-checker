const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const createMailer = require('../src/email');

const message = {
  to: 'student@example.invalid',
  subject: 'NJIT SMTP integration test',
  text: 'Synthetic course checker email for Mailpit.',
};

async function mailpit(path) {
  const response = await fetch(`http://mailpit:8025/api/v1/${path}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}

async function main() {
  const mailer = createMailer();
  switch (process.argv[2]) {
    case 'capture': {
      assert.deepEqual(await mailer.verify(), { status: 'verified' });
      assert.equal((await mailpit('messages')).total, 0);
      assert.deepEqual(await mailer.send(message), { status: 'accepted' });
      const inbox = await mailpit('messages');
      assert.equal(inbox.total, 1);
      const id = inbox.messages[0].ID;
      const captured = await mailpit(`message/${encodeURIComponent(id)}`);
      assert.equal(captured.From.Address, process.env.EMAIL_FROM);
      assert.deepEqual(captured.To.map(recipient => recipient.Address), [message.to]);
      assert.equal(captured.Subject, message.subject);
      assert.equal(captured.Text.replace(/\r?\n$/, ''), message.text);

      const disabled = createMailer({});
      assert.deepEqual(await disabled.send({ ...message, subject: 'Disabled delivery fixture' }), { status: 'disabled' });
      const after = await mailpit('messages');
      assert.equal(after.total, 1);
      assert.equal(after.messages[0].ID, id);
      break;
    }
    case 'outage': {
      const sanitized = error => {
        assert.equal(error.code, 'EMAIL_UNAVAILABLE');
        assert.equal(error.retryable, true);
        assert.equal(error.message, 'Email transport request failed.');
        assert.deepEqual(Object.keys(error).sort(), ['code', 'retryable']);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(inspect(error), /mailpit|example\.invalid|Synthetic course checker email|ECONNREFUSED|ENOTFOUND/);
        return true;
      };
      await assert.rejects(mailer.send(message), sanitized);
      await assert.rejects(mailer.verify(), sanitized);
      break;
    }
    default:
      throw new Error('Expected capture or outage.');
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
