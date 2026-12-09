// Invoked serially by test_pipeline.py with the identity of its disposable stack.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { devTools } from './chrome_pipe.mjs'

const { project, runId, compose, origin, containers, profile } = JSON.parse(readFileSync(0, 'utf8'))
const services = ['backend', 'db', 'frontend', 'db-storage']
assert.match(project, /^njit-banner-test-[a-f0-9]{32}$/)
assert.match(runId, /^[a-f0-9]{32}$/)
assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
const port = new URL(origin).port
assert.ok(port, 'The disposable frontend must use an explicit loopback port')
assert.ok(services.every(service => /^[a-f0-9]{64}$/.test(containers?.[service])),
  'The pipeline must supply full container IDs')
assert.ok(typeof profile === 'string' && isAbsolute(profile) && basename(profile).startsWith('njit-browser-test-')
  && readdirSync(profile).length === 0, 'The pipeline must supply a new browser profile directory')
const directory = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '')
const files = compose.flatMap((value, index) => value === '-f' ? [compose[index + 1]] : [])
assert.deepEqual(files.slice(0, 2), ['compose.yaml', 'auth-compose.yaml'].map(name => join(directory, name)))
assert.equal(files.length, 3)
assert.equal(basename(files[2]), 'ownership.json')
assert.deepEqual(compose, ['compose', '--env-file', '/dev/null', '-p', project, ...files.flatMap(file => ['-f', file])])
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 })
const volume = `${project}_auth-db`

function inspectStack() {
  const ids = services.map(service => containers[service])
  const actual = docker(...compose, 'ps', '-a', '-q', ...services).trim().split(/\s+/)
  assert.deepEqual(actual.sort(), [...ids].sort(), 'Compose must resolve only the supplied containers')
  const inspected = JSON.parse(docker('inspect', '--type', 'container', ...ids))
  const stack = Object.fromEntries(services.map((service, index) => {
    const container = inspected[index]
    const labels = container.Config.Labels
    assert.equal(container.Id, containers[service])
    assert.equal(labels['com.docker.compose.project'], project)
    assert.equal(labels['io.njit.course-checker.integration-run'], runId)
    assert.equal(labels['com.docker.compose.service'], service)
    assert.equal(labels['com.docker.compose.project.working_dir'], directory)
    assert.equal(labels['com.docker.compose.project.config_files'], files.join(','))
    return [service, container]
  }))
  const publish = stack.frontend.NetworkSettings.Ports['80/tcp']
  assert.deepEqual(publish, [{ HostIp: '127.0.0.1', HostPort: port }])
  assert.ok(stack.frontend.State.Running && stack['db-storage'].State.Running)
  assert.equal(stack['db-storage'].HostConfig.NetworkMode, 'none')
  for (const [service, path] of [['db', '/var/lib/mysql'], ['db-storage', '/storage']]) {
    const mount = stack[service].Mounts.find(entry => entry.Destination === path)
    assert.ok(mount?.Type === 'volume' && mount.Name === volume, 'MariaDB must use the owned volume')
    if (service === 'db-storage') assert.equal(mount.RW, false)
  }
  const [storage] = JSON.parse(docker('volume', 'inspect', volume))
  assert.equal(storage.Labels['com.docker.compose.project'], project)
  assert.equal(storage.Labels['io.njit.course-checker.integration-run'], runId)
  assert.equal(storage.Options?.type, 'tmpfs')
  for (const setting of ['DB_HOST=db', 'DB_USER=root', 'DB_NAME=njit_course_checker',
    'DB_PASSWORD=integration-only-password', 'APP_ENV=development', `APP_ORIGIN=${origin}`]) {
    assert.ok(stack.backend.Config.Env.includes(setting), 'Backend must use integration settings')
  }
  return stack
}

function ownedCommand(...args) {
  inspectStack()
  return docker(...compose, ...args)
}

function sql(statement, params) {
  const code = `const pool = require('./src/db');
    pool.execute(process.argv[1], JSON.parse(process.argv[2]))
      .then(([rows]) => process.stdout.write(JSON.stringify(rows)))
      .catch(error => { console.error(error.code || 'SQL failed'); process.exitCode = 1; })
      .finally(() => pool.end());`
  return JSON.parse(ownedCommand('exec', '-T', 'backend', 'node', '-e', code, statement, JSON.stringify(params)))
}

async function waitFor(predicate, description, timeout = 10000) {
  const deadline = Date.now() + timeout
  do {
    if (await predicate()) return
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

async function waitForHealth() {
  await waitFor(async () => {
    try { return (await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2000) })).ok }
    catch { return false }
  }, 'the disposable frontend health endpoint', 25000)
}

async function restartBackend() {
  const previous = inspectStack().backend.State.StartedAt
  ownedCommand('restart', 'backend')
  await waitForHealth()
  const restarted = inspectStack().backend.State
  assert.ok(restarted.Running && restarted.StartedAt !== previous, 'Backend process actually restarted')
  return restarted.StartedAt
}

inspectStack()
await restartBackend()
let chrome
try {
  chrome = spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ['--headless', '--disable-gpu', '--disable-breakpad', '--disable-crash-reporter',
      '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  const errors = []
  const cdp = devTools(chrome, errors)
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true })
  const send = (method, params) => cdp(method, params, sessionId)
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.fill = (id, text) => {
      const input = document.getElementById(id)
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    window.button = text => [...document.querySelectorAll('button')].find(node => node.textContent.trim() === text)
  ` })
  const evaluate = async (expression, userGesture = false) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture })
    if (result.exceptionDetails) throw new Error(`Chrome evaluation failed: ${result.exceptionDetails.text}`)
    return result.result.value
  }
  const waitForPage = (expression, description) => waitFor(async () => {
    try {
      return await evaluate(expression)
    } catch (error) {
      if (/execution context|context with specified id/i.test(error.message)) return false
      throw error
    }
  }, description)
  const onPage = (path, selector) => waitForPage(
    `location.pathname === ${JSON.stringify(path)} && Boolean(document.querySelector(${JSON.stringify(selector)}))`, path)
  const reloadDashboard = async () => {
    const previousDocument = await evaluate('performance.timeOrigin')
    await send('Page.reload')
    await waitForPage(`performance.timeOrigin !== ${previousDocument}
      && location.pathname === '/dashboard' && Boolean(window.button?.('Logout'))`, 'the reloaded dashboard')
  }
  const navigate = path => send('Page.navigate', { url: origin + path })
  const cookie = async () => (await send('Network.getCookies', { urls: [origin] })).cookies.find(row => row.name === 'njit.sid')
  const request = (path, payload) => evaluate(`(async () => {
    const payload = ${JSON.stringify(payload)}
    const response = await fetch(${JSON.stringify(path)}, {
      signal: AbortSignal.timeout(8000),
      ...(payload === undefined ? {} : { method: 'POST',
        headers: { 'X-Requested-With': 'NJIT-Course-Checker', 'Content-Type': 'application/json' },
        body: JSON.stringify(payload) }),
    })
    return { status: response.status, body: await response.json() }
  })()`)
  const auth = (path, payload) => request(`/api/auth/${path}`, payload)
  const username = `auth_fixture_${project.slice(-10)}`
  const email = `${username}@example.invalid`
  const password = 'Disposable browser password 938!'
  const credentials = { username, email, password }

  await navigate('/dashboard')
  await onPage('/login', '#username')
  assert.equal((await auth('me')).status, 401)
  for (const [route, headers] of [
    ['register', { Origin: 'https://unrelated.invalid', 'X-Requested-With': 'NJIT-Course-Checker' }],
    ['login', { Origin: origin }],
  ]) {
    const response = await fetch(`${origin}/api/auth/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}',
      signal: AbortSignal.timeout(8000),
    })
    assert.equal(response.status, 403)
  }
  assert.equal((await auth('register', { ...credentials, password: 'short' })).status, 400)
  await navigate('/register')
  await onPage('/register', '#register-confirm')
  await evaluate(`fill('register-username', ${JSON.stringify(username)});
    fill('register-email', ${JSON.stringify(email)});
    fill('register-password', ${JSON.stringify(password)});
    fill('register-confirm', ${JSON.stringify(password)});
    document.querySelector('button[type="submit"]').click()`)
  await onPage('/login', '[role="status"]')
  assert.match(await evaluate(`document.querySelector('[role="status"]').textContent`), /Account created/)
  assert.doesNotMatch(await evaluate(`document.querySelector('[role="status"]').textContent`), /Check your inbox/)
  const [user] = sql('SELECT id, LEFT(password_hash, 10) AS hash_prefix, email_verified FROM Users WHERE username=? AND email=?',
    [username, email])
  assert.equal(user.hash_prefix, '$argon2id$')
  assert.equal(user.email_verified, 0)
  const sessions = () => sql('SELECT session_id FROM sessions WHERE JSON_EXTRACT(data, "$.userId")=?', [user.id])
  assert.equal((await auth('register', credentials)).status, 409)
  assert.equal((await auth('login', { identifier: username, password: 'wrong password' })).status, 401)
  await evaluate(`fill('username', ${JSON.stringify(email)}); fill('password', ${JSON.stringify(password)});
    document.querySelector('button[type="submit"]').click()`)
  await onPage('/dashboard', 'button')
  const initial = await cookie()
  assert.ok(initial?.httpOnly)
  assert.equal(initial.sameSite, 'Lax')
  assert.equal(initial.secure, false)
  const assertUser = async () => {
    const restored = await auth('me')
    assert.equal(restored.status, 200)
    assert.equal(restored.body.user.id, user.id)
    assert.equal(restored.body.user.email_verified, false)
    assert.equal(restored.body.user.email_verification_required, false)
  }
  await assertUser()
  assert.equal((await auth('resend-verification', {})).status, 503)
  assert.equal((await request('/api/courses/options')).status, 200)
  assert.equal((await request('/api/watchlist')).status, 200)
  await navigate('/verification-required')
  await onPage('/dashboard', 'button')
  await navigate('/account')
  await onPage('/account', 'h1')
  await navigate('/verify-email#token=' + 'A'.repeat(43))
  await waitForPage(`location.pathname === '/verify-email' && location.hash === ''
    && Boolean(button('Verify email'))`, 'the verification confirmation')
  await evaluate(`button('Verify email').click()`)
  await waitForPage(`document.querySelector('[role=alert]')?.textContent.includes('currently unavailable')`, 'disabled verification')
  await navigate('/dashboard')
  await onPage('/dashboard', 'button')
  console.log('PASS: disabled email permits unverified accounts to use protected pages and APIs')
  const [firstSession] = sessions()
  assert.equal((await auth('login', { identifier: username, password })).status, 200)
  const saved = await cookie()
  assert.ok(saved && saved.value !== initial.value, 'Username login regenerated the browser cookie')
  const currentSessions = sessions()
  assert.equal(currentSessions.length, 1)
  assert.ok(currentSessions[0].session_id !== firstSession.session_id, 'The previous session row was destroyed')
  const assertSession = async () => {
    await assertUser()
    assert.ok((await cookie())?.value === saved.value, 'The browser kept the regenerated cookie')
    const rows = sessions()
    assert.equal(rows.length, 1)
    assert.ok(rows[0].session_id === currentSessions[0].session_id, 'The original session row survived')
  }

  const backendStarted = await restartBackend()
  await assertSession()
  await reloadDashboard()
  console.log('PASS: actual backend restart preserved the browser cookie, account and session row')

  const ready = { status: 200, body: { status: 'ready', database: 'ready', email: 'disabled' } }
  assert.deepEqual(await request('/api/ready'), ready)
  const dbStarted = inspectStack().db.State.StartedAt
  try {
    ownedCommand('stop', 'db')
    assert.equal(inspectStack().db.State.Running, false)
    assert.deepEqual(await auth('me'), { status: 503, body: { error: 'Service temporarily unavailable' } })
    assert.deepEqual(await request('/api/health'), { status: 503, body: { status: 'error', database: 'unavailable' } })
    await waitFor(async () => (await request('/api/ready')).status === 503, 'readiness during the outage', 25000)
    assert.deepEqual(await request('/api/ready'), {
      status: 503, body: { status: 'unavailable', database: 'unavailable', email: 'disabled' },
    })
  } finally {
    ownedCommand('start', '--wait', '--wait-timeout', '60', 'db')
    await waitForHealth()
  }
  const recovered = inspectStack()
  assert.ok(recovered.db.State.Running && recovered.db.State.StartedAt !== dbStarted)
  assert.equal(recovered.backend.State.StartedAt, backendStarted)
  await waitFor(async () => (await request('/api/ready')).status === 200, 'readiness after database recovery', 25000)
  assert.deepEqual(await request('/api/ready'), ready)
  await assertSession()
  console.log('PASS: actual MariaDB stop/start returned safe 503 responses and recovered the same session')

  await reloadDashboard()
  await evaluate(`button('Logout').click()`)
  await onPage('/login', '#username')
  assert.equal((await auth('me')).status, 401)
  assert.ok(!(await cookie()), 'Logout removed the browser cookie')
  assert.deepEqual(sessions(), [])
  console.log('PASS: browser route guard, registration, Argon2id, unverified email, mutation guards, validation, both login identifiers, cookie flags, regeneration and logout')

  // The catalog browser scenario already checks the redirect after idle expiry.
  assert.equal((await auth('login', { identifier: username, password })).status, 200)
  await assertUser()
  const [expiringSession] = sessions()
  sql('UPDATE sessions SET data=JSON_SET(data, "$.authenticatedAt", ?) WHERE session_id=?',
    [Date.now() - 9 * 3600000, expiringSession.session_id])
  const beforeExpiryNavigation = await evaluate('performance.timeOrigin')
  await navigate('/dashboard')
  await waitForPage(`performance.timeOrigin !== ${beforeExpiryNavigation}
    && location.pathname === '/login' && Boolean(document.getElementById('username'))`, 'the absolute-expiry redirect')
  assert.equal((await auth('me')).status, 401)
  assert.deepEqual(sessions(), [])
  console.log('PASS: absolute expiry redirected the browser and destroyed the expired session')

  assert.equal((await auth('login', { identifier: username, password })).status, 200)
  await navigate('/account')
  await onPage('/account', '#account-email')
  const screenshots = process.env.ACCOUNT_SETTINGS_SCREENSHOTS
  async function press(key, code, virtualKey, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: virtualKey, modifiers })
    }
  }
  async function capture(name, fullPage = false) {
    if (!screenshots) return
    const options = { format: 'png' }
    if (fullPage) {
      const { cssContentSize: { width, height } } = await send('Page.getLayoutMetrics')
      options.captureBeyondViewport = true
      options.clip = { x: 0, y: 0, width, height, scale: 1 }
    }
    const { data } = await send('Page.captureScreenshot', options)
    await writeFile(join(screenshots, name), Buffer.from(data, 'base64'))
  }
  for (const [width, height] of [[1440, 1024], [768, 980], [390, 844], [320, 700]]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 })
    await evaluate(`document.activeElement.blur(); scrollTo(0,0)`)
    const layout = await evaluate(`(() => {
      const rect = id => document.getElementById(id).getBoundingClientRect();
      const cards = [...document.querySelectorAll('main section')].map(node => node.getBoundingClientRect());
      const ids = ['account-username', 'account-email', 'account-currentPassword', 'account-newPassword', 'account-confirmNewPassword'];
      const last = cards.at(-1);
      const deleteButton = document.querySelector('section[aria-labelledby=account-danger-heading] button');
      const close = (left, right) => Math.abs(left - right) < 2;
      return {
        width: innerWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
        sameCards: cards.length === 3 && cards.every(card => close(card.left, last.left) && close(card.width, last.width)),
        sameFields: ids.every(id => close(rect(id).left, rect(ids[0]).left) && close(rect(id).right, rect(ids[0]).right)),
        stacked: ids.every(id => rect(id).top >= document.querySelector('label[for=' + id + ']').getBoundingClientRect().bottom),
        readableProfile: [...document.querySelectorAll('main textarea')].every(field => field.scrollHeight <= field.clientHeight),
        rightAligned: close(deleteButton.getBoundingClientRect().right, rect(ids[0]).right) && close(button('Change Password').getBoundingClientRect().right, rect(ids[0]).right),
      };
    })()`)
    assert.deepEqual(layout, { width, overflow: false, sameCards: true, sameFields: true, stacked: width < 768, readableProfile: true, rightAligned: true })
    await capture(`account-settings-${width}.png`, true)
    await evaluate(`button('Delete Account').click()`)
    const dialogLayout = await evaluate(`(() => {
      const dialog = document.querySelector('dialog');
      const bounds = dialog.getBoundingClientRect();
      const focus = getComputedStyle(document.activeElement);
      return { modal: dialog.matches(':modal'), inBounds: bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth
        && bounds.top >= 0 && bounds.bottom <= innerHeight, focused: document.activeElement.textContent.trim(),
        color: focus.outlineColor, style: focus.outlineStyle, width: focus.outlineWidth, border: focus.borderTopColor,
        overflow: document.documentElement.scrollWidth > innerWidth };
    })()`)
    assert.deepEqual(dialogLayout, { modal: true, inBounds: true, focused: 'Cancel', color: 'rgb(214, 0, 0)',
      style: 'solid', width: '2px', border: 'rgba(0, 0, 0, 0)', overflow: false })
    if (width === 320) {
      const { root } = await send('DOM.getDocument')
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: 'dialog' })
      const { nodes } = await send('Accessibility.getPartialAXTree', { nodeId })
      const accessibleDialog = nodes.find(node => node.role?.value === 'dialog')
      assert.equal(accessibleDialog?.name?.value, 'Delete your account?')
      assert.match(accessibleDialog?.description?.value, /cannot be undone/)
      await press('Tab', 'Tab', 9, 8)
      assert.equal(await evaluate(`document.activeElement.getAttribute('aria-label')`), 'Show current password')
      await press('Tab', 'Tab', 9)
      assert.equal(await evaluate(`document.activeElement.textContent.trim()`), 'Cancel')
      await press('Tab', 'Tab', 9)
      const afterLast = await evaluate(`document.activeElement === document.body ? 'browser'
        : document.querySelector('dialog').contains(document.activeElement) ? 'dialog' : 'background'`)
      assert.notEqual(afterLast, 'background')
      if (afterLast === 'browser') await press('Tab', 'Tab', 9)
      assert.equal(await evaluate(`document.querySelector('dialog').contains(document.activeElement)`), true)
      await evaluate(`button('Cancel').focus()`)
    }
    await capture(`account-settings-delete-modal-${width}.png`)
    await evaluate(`button('Cancel').click()`)
    await waitForPage(`!document.querySelector('dialog').open && document.activeElement === button('Delete Account')`, 'focus returning to Delete Account')
  }
  assert.deepEqual(await evaluate(`['account-username', 'account-email'].map(id => document.getElementById(id).readOnly)`), [true, true])
  assert.equal(await evaluate(`['account-username', 'account-email'].every(id => {
    const field = document.getElementById(id); field.focus(); field.select();
    return field.value.slice(field.selectionStart, field.selectionEnd) === field.value
      && getComputedStyle(field).outlineColor === 'rgb(214, 0, 0)';
  })`), true)
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('main form input')).map(field => [field.name, field.autocomplete])`), [
    ['username', 'username'], ['currentPassword', 'current-password'], ['newPassword', 'new-password'],
    ['confirmNewPassword', 'new-password'], ['username', 'username'], ['currentPassword', 'current-password'],
  ])
  assert.equal(await evaluate(`button('Change Password').disabled`), true)
  const rotatedPassword = 'Updated disposable browser password 731!'
  await evaluate(`fill('account-currentPassword', 'incorrect');
    fill('account-newPassword', ${JSON.stringify(rotatedPassword)});
    fill('account-confirmNewPassword', 'mismatched');
    document.querySelector('[aria-label="Show new password"]').click()`)
  await waitForPage(`!button('Change Password').disabled`, 'completed password form')
  await evaluate(`button('Change Password').click()`)
  await waitForPage(`document.getElementById('account-confirmNewPassword-error')?.textContent === 'Passwords do not match.'`, 'inline password mismatch')
  assert.equal(await evaluate(`document.documentElement.scrollWidth <= innerWidth`), true)
  assert.deepEqual(await evaluate(`['currentPassword', 'newPassword', 'confirmNewPassword'].map(name => document.getElementById('account-' + name).type)`), ['password', 'text', 'password'])
  await evaluate(`fill('account-confirmNewPassword', ${JSON.stringify(rotatedPassword)})`)
  await evaluate(`button('Change Password').click()`)
  await waitForPage(`document.getElementById('account-currentPassword-error')?.textContent === 'Current password is incorrect.'`, 'wrong current password feedback')
  const beforeChange = await cookie()
  await evaluate(`fill('account-currentPassword', ${JSON.stringify(password)})`)
  await waitForPage(`getComputedStyle(button('Change Password')).backgroundColor === 'rgb(214, 0, 0)'`, 'enabled NJIT-red primary action')
  await evaluate(`window.originalAccountFetch = window.fetch;
  window.holdNextAccountRequest = path => {
    window.accountAttempts = 0;
    window.releaseAccountRequest = undefined;
    window.fetch = async (url, options) => {
      if (url === path) {
        ++window.accountAttempts;
        await new Promise(resolve => { window.releaseAccountRequest = resolve });
      }
      return originalAccountFetch(url, options);
    };
  };
  holdNextAccountRequest('/api/auth/change-password')`)
  await evaluate(`button('Change Password').click()`)
  await waitForPage(`button('Changing password…')?.disabled && typeof releaseAccountRequest === 'function'`, 'pending password change')
  assert.equal(await evaluate(`document.documentElement.scrollWidth <= innerWidth`), true)
  await evaluate(`document.querySelector('section[aria-labelledby=account-security-heading] form').dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }))`)
  assert.equal(await evaluate(`accountAttempts`), 1)
  await evaluate(`releaseAccountRequest(); window.fetch = originalAccountFetch`)
  await waitForPage(`document.querySelector('main [role=status]')?.textContent === 'Password changed successfully.'`, 'inline password success')
  assert.equal(await evaluate(`document.documentElement.scrollWidth <= innerWidth`), true)
  assert.ok((await cookie())?.value !== beforeChange.value)
  assert.equal(await evaluate(`['currentPassword', 'newPassword', 'confirmNewPassword'].every(name => {
    const input = document.getElementById('account-' + name); return input.value === '' && input.type === 'password';
  })`), true)
  await assertUser()
  await evaluate(`button('Delete Account').click(); fill('delete-account-password', 'cancel this attempt')`)
  assert.equal(await evaluate(`!document.querySelector('main .feedback-success')`), true)
  await press('Escape', 'Escape', 27)
  await waitForPage(`!document.querySelector('dialog').open && !document.getElementById('delete-account-password').value`, 'Escape clears deletion confirmation')
  await assertUser()
  await evaluate(`button('Delete Account').click(); fill('delete-account-password', 'incorrect')`)
  await waitForPage(`!document.querySelector('dialog button[type=submit]').disabled`, 'completed deletion confirmation')
  await evaluate(`document.querySelector('dialog button[type=submit]').click()`)
  await waitForPage(`document.getElementById('delete-account-password-error')?.textContent === 'Current password is incorrect.'`, 'deletion password error')
  assert.equal(await evaluate(`(() => {
    const field = document.getElementById('delete-account-password');
    return field.value === '' && field === document.activeElement && field.getAttribute('aria-invalid') === 'true'
      && field.getAttribute('aria-describedby') === 'delete-account-password-error'
      && document.getElementById('delete-account-password-error').getAttribute('role') === 'alert';
  })()`), true)
  await evaluate(`fill('delete-account-password', ${JSON.stringify(rotatedPassword)})`)
  await evaluate(`holdNextAccountRequest('/api/auth/delete-account')`)
  await evaluate(`document.querySelector('dialog button[type=submit]').click()`, true)
  await waitForPage(`button('Deleting account…')?.disabled && document.querySelector('dialog input[type=password]').readOnly
    && typeof releaseAccountRequest === 'function'`, 'pending deletion')
  await evaluate(`document.querySelector('dialog form').dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }))`)
  await press('Escape', 'Escape', 27)
  assert.deepEqual(await evaluate(`({ attempts: accountAttempts, open: document.querySelector('dialog').open })`), { attempts: 1, open: true })
  await evaluate(`releaseAccountRequest(); window.fetch = originalAccountFetch`)
  await onPage('/login', '#username')
  assert.equal((await auth('me')).status, 401)
  assert.ok(!(await cookie()))
  assert.deepEqual(sessions(), [])
  assert.equal((await auth('login', { identifier: username, password: rotatedPassword })).status, 401)
  assert.equal((await auth('register', credentials)).status, 201)
  const rateUser = (await auth('login', { identifier: username, password })).body.user.id
  await navigate('/account')
  await onPage('/account', '#account-email')
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal(await evaluate(`fetch('/api/auth/change-password', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'NJIT-Course-Checker', 'X-Expected-User-Id': '${rateUser}' },
      body: JSON.stringify({ currentPassword: 'incorrect', newPassword: 'another fixture password', confirmNewPassword: 'another fixture password' }),
    }).then(response => response.status)`), 400)
  }
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = async (url, options) => {
      const response = await original(url, options);
      if (url === '/api/auth/delete-account' && response.status === 429) window.accountRetrySeconds = Number(response.headers.get('Retry-After'));
      return response;
    };
  })()`)
  await evaluate(`button('Delete Account').click(); fill('delete-account-password', 'incorrect')`)
  await waitForPage(`!document.querySelector('dialog button[type=submit]').disabled`, 'ready to observe actual server rate limit')
  await evaluate(`document.querySelector('dialog button[type=submit]').click()`)
  const cooldown = `document.getElementById('account-delete-cooldown')?.textContent`
  await waitForPage(`${cooldown}?.includes('minutes') && document.activeElement === button('Cancel')`, 'minute countdown and focus after the server response')
  const firstCountdown = await evaluate(cooldown)
  const retrySeconds = await evaluate(`accountRetrySeconds`)
  const displayedSeconds = [...firstCountdown.matchAll(/(\d+) (minute|second)s?/g)].reduce((total, [, value, unit]) =>
    total + Number(value) * (unit === 'minute' ? 60 : 1), 0)
  assert.ok(retrySeconds >= displayedSeconds && retrySeconds - displayedSeconds <= 2)
  assert.equal(await evaluate(`button('Change Password').disabled && document.querySelector('dialog button[type=submit]').disabled
    && document.getElementById('delete-account-password').value === '' && document.activeElement === button('Cancel')
    && document.documentElement.scrollWidth <= innerWidth`), true)
  await evaluate(`button('Cancel').click(); button('Delete Account').click()`)
  await waitForPage(`document.querySelector('dialog').open && ${cooldown} && ${cooldown} !== ${JSON.stringify(firstCountdown)}`, 'the same countdown continued after reopening')
  await capture('account-settings-cooldown-320.png')
  await evaluate(`button('Cancel').click()`)
  assert.equal((await auth('me')).body.user.id, rateUser)
  console.log('PASS: Account Settings at 1440, 768, 390 and 320 px, including keyboard focus, password lifecycle, and shared server rate limit')

  // Restart around the limiter assertions so every request counts from zero
  // and the other browser scenarios receive fresh rate-limit counters.
  await restartBackend()
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.equal((await auth('login', { identifier: username, password: 'bad' })).status, 401)
  }
  const limited = { status: 429, body: { error: 'Too many attempts; try again later' } }
  assert.deepEqual(await auth('login', { identifier: username, password: 'bad' }), limited)
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await auth('register', credentials)).status, 409)
  }
  assert.deepEqual(await auth('register', credentials), limited)
  console.log('PASS: fresh backend limits login on attempt 11 and registration on attempt 6')
  assert.deepEqual(errors, [])
} finally {
  try {
    if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise(resolve => chrome.once('exit', resolve))
      chrome.kill('SIGTERM')
      await Promise.race([exited, delay(5000, undefined, { ref: false })])
      if (chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill('SIGKILL')
        await exited
      }
    }
  } finally {
    // Keep rate-limit counters isolated from the subsequent scenarios even
    // when an earlier assertion fails.
    await restartBackend()
  }
}
