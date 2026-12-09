import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { devTools } from './chrome_pipe.mjs'

const { project, runId, origin, backend, inbox, profile, compose } = JSON.parse(readFileSync(0, 'utf8'))
assert.match(project, /^njit-verify-test-[a-f0-9]{32}$/)
assert.match(runId, /^[a-f0-9]{32}$/)
assert.match(backend, /^[a-f0-9]{64}$/)
assert.match(origin, /^http:\/\/localhost:[1-9]\d{0,4}$/)
assert.match(inbox, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
assert.equal(compose[compose.indexOf('-p') + 1], project)
assert.ok(isAbsolute(profile) && basename(profile).startsWith('njit-browser-test-') && readdirSync(profile).length === 0)

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 15000 })
}

const [container] = JSON.parse(docker('inspect', '--type', 'container', backend))
assert.equal(container.Config.Labels['com.docker.compose.project'], project)
assert.equal(container.Config.Labels['io.njit.course-checker.integration-run'], runId)
assert.equal(container.Config.Labels['com.docker.compose.service'], 'backend')
assert.ok(container.Config.Env.includes('DB_HOST=db') && container.Config.Env.includes('DB_PASSWORD=integration-only-password'))

const email = 'verification_browser@example.invalid'
const correctedEmail = 'verification_browser+corrected@example.invalid'
const other = 'verification_other@example.invalid'
const password = 'verification-browser-fixture-password'
const requiredPath = '/verification-required'

function sql(statement, params = []) {
  const code = `const pool = require('./src/db');
    pool.execute(process.argv[1], JSON.parse(process.argv[2]))
      .then(([rows]) => process.stdout.write(JSON.stringify(rows)))
      .finally(() => pool.end());`
  return JSON.parse(docker('exec', backend, 'node', '-e', code, statement, JSON.stringify(params)))
}

async function waitFor(predicate, description, timeout = 10000) {
  const deadline = Date.now() + timeout
  do {
    const result = await predicate()
    if (result) return result
    await delay(100)
  } while (Date.now() < deadline)
  assert.fail(`Timed out waiting for ${description}`)
}

async function mailpit(path) {
  const response = await fetch(`${inbox}/api/v1/${path}`, { signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200)
  return response.json()
}

async function message(subject, count = 1, recipient = email) {
  const messages = await waitFor(async () => {
    const { messages = [] } = await mailpit('messages')
    const matches = messages.filter(mail => mail.Subject === subject && mail.To.some(to => to.Address === recipient))
    return matches.length === count && matches
  }, 'worker delivery to Mailpit', 20000)
  return mailpit(`message/${encodeURIComponent(messages[0].ID)}`)
}

async function observe(status, enrolled) {
  const response = await fetch(`${origin}/api/internal/sync/department`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer integration-only-checker-token' },
    body: JSON.stringify({
      subject: 'CS', term: '202710',
      sections: [{
        course: 'CS 100', title: 'Intro to Computing', crn: '12345', section: '001',
        status, max_enrollment: 30, current_enrollment: enrolled,
      }],
    }),
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(response.status, 200)
}

const errors = []
const chrome = spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless', '--disable-gpu', '--disable-breakpad', '--disable-crash-reporter',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-pipe',
    `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })

try {
  const cdp = devTools(chrome, errors)
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true })
  const send = (method, params) => cdp(method, params, sessionId)
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  const browserFixture = `
    window.fill = (id, value) => {
      const field = document.getElementById(id)
      const select = field instanceof HTMLSelectElement
      Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set.call(field, value)
      field.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
    }
    window.button = text => [...document.querySelectorAll('button')].find(node => node.textContent.trim() === text)
    window.verificationPosts = 0
    window.watchlistRequests = 0
    window.dashboardMounted = false
    new MutationObserver(() => {
      if (document.querySelector('#watchlist-heading')) window.dashboardMounted = true
    }).observe(document, { childList: true, subtree: true })
    const realFetch = window.fetch.bind(window)
    window.fetch = async (path, options) => {
      if (path === '/api/watchlist') window.watchlistRequests++
      if (path === '/api/auth/verify-email') {
        window.verificationPosts++
        if (window.holdVerification) {
          return new Promise(resolve => { window.releaseVerification = () => resolve(realFetch(path, options)) })
        }
      }
      const response = await realFetch(path, options)
      if (response.status === 201 && path === '/api/auth/register') {
        window.registration = { status: response.status, body: await response.clone().json() }
      }
      if (response.ok && path === '/api/watchlist' && !options?.method && window.holdWatchlist) {
        window.holdWatchlist = false
        const data = await response.clone().json()
        response.json = () => new Promise(resolve => {
          window.releaseWatchlist = () => {
            resolve(data)
            return options.signal.aborted
          }
        })
      }
      if (response.ok && ((path === '/api/auth/login' && window.omitLoginPolicy) ||
          (path === '/api/auth/me' && (window.invalidSessionPolicy || sessionStorage.getItem('fixture-stale-policy'))))) {
        const data = await response.json()
        if (path.endsWith('/login')) delete data.user.email_verification_required
        else if (window.invalidSessionPolicy) data.user.email_verification_required = 'false'
        else {
          sessionStorage.removeItem('fixture-stale-policy')
          data.user.email_verification_required = false
        }
        return Response.json(data, { status: response.status })
      }
      return response
    }
  `
  await send('Page.addScriptToEvaluateOnNewDocument', { source: browserFixture })
  const evaluateIn = async (session, expression) => {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session)
    if (result.exceptionDetails) {
      throw new Error(`Browser evaluation failed: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`)
    }
    return result.result.value
  }
  const evaluate = expression => evaluateIn(sessionId, expression)

  async function verificationLink(count, recipient = email) {
    const mail = await message('Verify your NJIT Course Checker email', count, recipient)
    const path = /\/verify-email#token=[A-Za-z0-9_-]{43}/.exec(mail.Text)?.[0]
    assert.ok(path && mail.Text.split(/\r?\n/).includes(origin + path), 'Plain text includes the exact disposable verification URL')
    const url = origin + path
    const links = await evaluate(`Array.from(new DOMParser().parseFromString(${JSON.stringify(mail.HTML)}, 'text/html').links,
      anchor => ({ label: anchor.textContent.trim(), href: anchor.getAttribute('href') }))`)
    assert.deepEqual(links, [{ label: 'Verify email address', href: url }, { label: url, href: url }])
    return links[0].href
  }
  const waitIn = (session, expression, description) => waitFor(async () => {
    try { return await evaluateIn(session, expression) }
    catch (error) {
      if (/execution context|context with specified id/i.test(error.message)) return false
      throw error
    }
  }, description)
  const waitPage = (expression, description) => waitIn(sessionId, expression, description)
  const navigate = url => send('Page.navigate', { url: url.startsWith('/') ? origin + url : url })
  const click = text => evaluate(`button(${JSON.stringify(text)}).click()`)
  const text = (selector, expected) => `document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(expected)})`
  const confirmedPage = () => waitPage("location.pathname === '/verify-email' && location.hash === '' && Boolean(button('Verify email'))", 'the confirmation page')
  const dashboard = () => waitPage("location.pathname === '/dashboard' && Boolean(button('Search Courses'))", 'the dashboard')
  const deepLink = '/account?view=profile#settings'
  const atDeepLink = `location.pathname + location.search + location.hash === '${deepLink}' && Boolean(document.querySelector('#account-email'))`
  const storedLink = "sessionStorage.getItem('njit:verification-link')"
  const title = "document.querySelector('header a')"
  async function reload() {
    const previous = await evaluate('performance.timeOrigin')
    await send('Page.reload')
    await waitPage(`performance.timeOrigin !== ${previous}`, 'reload creating a new document')
  }
  const verificationRequired = () => waitPage(
    `location.pathname === '${requiredPath}' && document.querySelector('main h1')?.textContent === 'Verify your email'`, 'the verification-required page')
  const followLink = path => evaluate(`document.querySelector('main a[href="${path}"]').click()`)
  const loginForm = "location.pathname === '/login' && Boolean(document.getElementById('username'))"
  const confirmForm = "location.pathname === '/verify-email' && Boolean(window.button?.('Verify email'))"
  const requiredForm = `location.pathname === '${requiredPath}' && Boolean(window.button?.('Check verification status'))`
  const watched = "document.querySelector('#watchlist-summary dd')?.textContent === '1' && document.querySelector('tbody')?.textContent.includes('12345')"
  const empty = "document.body.textContent.includes('Your watchlist is empty.')"
  const login = async (account, next, session = sessionId) => {
    await waitIn(session, loginForm, 'login')
    await evaluateIn(session, `fill('username', ${JSON.stringify(account)}); fill('password', ${JSON.stringify(password)});
      document.querySelector('button[type=submit]').click()`)
    await next()
  }
  async function openTab(path, browserContextId) {
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId })
    const { sessionId: session } = await cdp('Target.attachToTarget', { targetId, flatten: true })
    await cdp('Page.enable', {}, session)
    await cdp('Runtime.enable', {}, session)
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: browserFixture }, session)
    await cdp('Page.navigate', { url: new URL(path, origin).href }, session)
    return {
      session,
      wait: (expression, description) => waitIn(session, expression, description),
      evaluate: expression => evaluateIn(session, expression),
      close: () => cdp('Target.closeTarget', { targetId }),
    }
  }
  const request = (path, method = 'GET', body) => evaluate(`fetch(${JSON.stringify(path)}, {
    method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'NJIT-Course-Checker' },
    body: JSON.stringify(${JSON.stringify(body)}),
  }).then(async response => ({ status: response.status, body: await response.json() }))`)
  const expectInvalid = async () => {
    await click('Verify email')
    await waitPage(text('[role=alert]', 'invalid or expired'), 'the invalid-link response')
  }
  const verified = () => evaluate("fetch('/api/auth/me').then(r => r.json()).then(r => r.user.email_verified)")

  const asset = () => evaluate("document.querySelector('script[type=module]').getAttribute('src')")
  await navigate('/login')
  await waitPage("Boolean(document.getElementById('username'))", 'login in the previous build')
  const oldAsset = await asset()
  const oldDocument = await evaluate('performance.timeOrigin')
  const deploy = (...args) => execFileSync('docker', [...compose, ...args], {
    timeout: 120000, stdio: 'pipe',
  })
  deploy('build', 'frontend')
  deploy('up', '-d', '--no-deps', '--no-build', 'frontend')
  await waitFor(async () => {
    try { return (await fetch(origin + '/login')).ok } catch { return false }
  }, 'the rebuilt frontend')
  assert.equal(await evaluate('performance.timeOrigin'), oldDocument)
  assert.equal(await asset(), oldAsset)
  await send('Page.reload')
  await waitPage(`performance.timeOrigin !== ${oldDocument} && Boolean(document.getElementById('username'))`, 'new document after reload')
  const newAsset = await asset()
  assert.notEqual(newAsset, oldAsset)
  for (const path of ['/', '/index.html', '/login', '/verify-email']) {
    const reply = await fetch(origin + path)
    assert.equal(reply.status, 200)
    assert.equal(reply.headers.get('cache-control'), 'no-cache')
  }
  const assetResponse = await fetch(origin + newAsset)
  assert.match(assetResponse.headers.get('cache-control'), /max-age=31536000, immutable/)
  console.log('PASS older document kept its bundle across a frontend rebuild and reload picked up the new bundle')

  async function clickMailpitLink() {
    const { targetId: mailTarget } = await cdp('Target.createTarget', { url: 'about:blank' })
    const mailSession = (await cdp('Target.attachToTarget', { targetId: mailTarget, flatten: true })).sessionId
    const mailSend = (method, params) => cdp(method, params, mailSession)
    const mailEval = async (expression, options = {}) => (
      await mailSend('Runtime.evaluate', { expression, ...options, returnByValue: true })
    ).result.value
    await mailSend('Page.navigate', { url: inbox })
    const subject = "[...document.querySelectorAll('b')].find(el => el.textContent.trim() === 'Verify your NJIT Course Checker email')"
    await waitFor(() => mailEval(`Boolean(${subject})`), 'Mailpit inbox message')
    await mailEval(`(${subject}).click()`)
    const frame = await waitFor(async () => (await mailSend('Page.getFrameTree')).frameTree.childFrames
      ?.find(child => child.frame.url === 'about:srcdoc')?.frame, 'Mailpit HTML preview')
    const world = await mailSend('Page.createIsolatedWorld', { frameId: frame.id })
    const inside = await waitFor(() => mailEval(`(() => {
      const link = document.querySelector('a[href*="/verify-email#"]')
      if (!link) return null
      const r = link.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`, { contextId: world.executionContextId }), 'verification anchor in preview')
    const outside = await mailEval(`(() => {
      const frame = document.getElementById('preview-html')
      frame.scrollIntoView({block:'center'})
      const r = frame.getBoundingClientRect()
      return { x:r.x + frame.clientLeft, y:r.y + frame.clientTop }
    })()`)
    const point = { x: outside.x + inside.x, y: outside.y + inside.y }
    for (const type of ['mousePressed', 'mouseReleased']) {
      await mailSend('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    }
    const opened = await waitFor(async () => (await cdp('Target.getTargets')).targetInfos.find(
      t => t.type === 'page' && t.targetId !== targetId && t.url.startsWith(origin + '/verify-email')
    ), 'new verification tab from Mailpit')
    const openedSession = (await cdp('Target.attachToTarget', { targetId: opened.targetId, flatten: true })).sessionId
    await waitFor(async () => (await cdp('Runtime.evaluate', {
      expression: "location.pathname === '/verify-email' && location.hash === '' && document.querySelector('main button[type=submit]')?.textContent === 'Verify email'",
      returnByValue: true,
    }, openedSession)).result.value, 'explicit verification confirmation from Mailpit')
    const automaticRequest = await cdp('Runtime.evaluate', {
      expression: "performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname === '/api/auth/verify-email')",
      returnByValue: true,
    }, openedSession)
    assert.equal(automaticRequest.result.value, false)
    assert.equal(await verified(), false)
    await cdp('Target.closeTarget', { targetId: opened.targetId })
    await cdp('Target.closeTarget', { targetId: mailTarget })
    console.log('PASS Mailpit UI opened explicit confirmation in a new tab without consuming the token')
  }

  await navigate('/register')
  await waitPage("Boolean(document.getElementById('register-confirm'))", 'registration form')
  const registrationDocument = await evaluate('performance.timeOrigin')
  await evaluate(`fill('register-username', 'verification_browser'); fill('register-email', 'student..alias@example.invalid');
    fill('register-password', ${JSON.stringify(password)}); fill('register-confirm', ${JSON.stringify(password)});
    document.querySelector('button[type=submit]').click()`)
  await waitPage(text('#register-email-error', 'Enter a single email address'), 'field-level registration validation')
  assert.equal(await evaluate("document.getElementById('register-email').getAttribute('aria-invalid')"), 'true')
  assert.deepEqual(sql('SELECT username FROM Users WHERE username = ?', ['verification_browser']), [])
  await evaluate(`fill('register-email', ${JSON.stringify(email)}); document.querySelector('button[type=submit]').click()`)
  await waitPage(text('[role=status]', 'Check your inbox'), 'registration success with email guidance')
  assert.deepEqual(await evaluate('window.registration'), {
    status: 201,
    body: { message: 'Account created. Please log in.', verification_email_queued: true },
  })
  console.log('PASS healthy registration omits the delay flag and Login shows normal inbox guidance')
  const first = await verificationLink(1)
  // This account represents a pre-existing user with no verification issuance.
  sql(`INSERT INTO Users (username, email, password_hash)
    SELECT 'verification_other', ?, password_hash FROM Users WHERE email = ?`, [other, email])

  const signedOutTab = await openTab('/login')
  await signedOutTab.wait(loginForm, 'signed-out tab before login')
  const loginDocument = await signedOutTab.evaluate('performance.timeOrigin')
  await login(email, verificationRequired)
  assert.equal(await evaluate(`${title}.getAttribute('href')`), requiredPath)
  await signedOutTab.wait("Boolean(button('Logout'))", 'signed-in navigation in the other tab')
  assert.equal(await signedOutTab.evaluate('performance.timeOrigin'), loginDocument)
  await signedOutTab.close()
  console.log('PASS login updated the signed-in navigation in another tab')
  assert.ok(await evaluate(`performance.timeOrigin === ${registrationDocument} && !window.dashboardMounted && window.watchlistRequests === 0`))
  assert.ok(await evaluate(text('main strong', email)))
  await clickMailpitLink()
  const { user: pendingUser } = (await request('/api/auth/me')).body
  assert.equal(pendingUser.email_verified, false)
  assert.equal(pendingUser.email_verification_required, true)
  for (const path of ['/dashboard', '/account']) {
    await navigate(path)
    await verificationRequired()
    assert.ok(await evaluate("!document.querySelector('header a[href=\"/dashboard\"], header a[href=\"/account\"]')"))
  }
  await followLink('/delete-account')
  await waitPage("location.pathname === '/delete-account' && Boolean(button('Delete Account'))",
    'password-confirmed deletion before verification')
  assert.ok(await evaluate("!document.getElementById('account-newPassword')"))
  await click('Delete Account')
  await evaluate("fill('delete-account-password', 'wrong password'); document.querySelector('dialog button[type=submit]').click()")
  await waitPage(text('dialog [role=alert]', 'Current password is incorrect.'), 'incorrect password rejected')
  await click('Cancel')
  await followLink(requiredPath)
  await verificationRequired()
  assert.equal((await request('/api/auth/me')).body.user.id, pendingUser.id)
  for (const [path, method, body] of [
    ['/api/courses/options'], ['/api/courses?term=202710&subject=CS'], ['/api/watchlist'],
    ['/api/watchlist', 'POST', { section_id: 1 }], ['/api/watchlist/1', 'PATCH', { notifications_enabled: true }],
    ['/api/watchlist/1', 'DELETE', {}],
  ]) {
    assert.deepEqual(await request(path, method, body), {
      status: 403, body: { error: 'Email verification required', code: 'EMAIL_VERIFICATION_REQUIRED' },
    })
  }
  assert.equal((await request('/api/health')).status, 200)
  await observe('CLOSED', 30)
  // Simulate stale client auth once. The watchlist response comes from the real backend.
  await evaluate("sessionStorage.setItem('fixture-stale-policy', 'yes')")
  await navigate('/dashboard')
  await verificationRequired()
  assert.equal(await evaluate('window.watchlistRequests'), 1)
  console.log('PASS a real verification-required 403 refreshed auth and redirected without repeating the watchlist request')
  await click('Logout')
  await waitPage("location.pathname === '/login' && Boolean(document.getElementById('username'))", 'restricted user logout')
  assert.equal((await request('/api/auth/me')).status, 401)
  await evaluate("window.omitLoginPolicy = true")
  await login(email, verificationRequired)
  await click('Logout')
  await waitPage("location.pathname === '/login' && Boolean(document.getElementById('username'))", 'logout after login policy fallback')
  await evaluate('window.omitLoginPolicy = true; window.invalidSessionPolicy = true; window.dashboardMounted = false; window.watchlistRequests = 0')
  await login(email, () => waitPage(
    `location.pathname === '/login' && ${text('main [role=alert]', 'Unable to check your session')}`,
    'login fails safely when session policy is malformed'))
  assert.ok(await evaluate('!window.dashboardMounted && window.watchlistRequests === 0'))
  assert.equal(await evaluate(`fetch('/api/auth/logout', {method:'POST', headers:{
    'Content-Type':'application/json', 'X-Requested-With':'NJIT-Course-Checker',
    'X-Expected-User-Id': '${pendingUser.id}'}, body:'{}'}).then(r=>r.status)`), 204)
  console.log('PASS login recovered a missing policy through /me and blocked access for a malformed session policy')
  console.log('PASS unverified login, direct protected route and API guards, logout, health and checker ingestion')

  await navigate('/verify-email')
  await waitPage(text('[role=alert]', 'missing its token'), 'missing token')
  await navigate('/verify-email#token=short')
  await waitPage(text('[role=alert]', 'malformed'), 'malformed token')
  assert.equal(await evaluate('window.verificationPosts'), 0)
  assert.equal(await evaluate(storedLink), null)

  await navigate(deepLink)
  await waitPage(loginForm, 'signed-out deep link redirect')
  assert.equal(await evaluate(`${title}.getAttribute('href')`), '/login')
  await navigate(first)
  await waitPage(text('main', 'Log in with the account that received'), 'the signed-out verification redirect')
  const secret = new URL(first).hash.slice('#token='.length)
  assert.ok(await evaluate(`location.hash === '' && location.search === '' &&
    !JSON.stringify(history.state).includes(${JSON.stringify(secret)}) && localStorage.length === 0 &&
    JSON.parse(${storedLink}).token === ${JSON.stringify(secret)} && window.verificationPosts === 0`),
  'The token is confined to tab storage after fragment removal')
  const cleanTab = await openTab('/verify-email')
  await cleanTab.wait(text('[role=alert]', 'missing its token'), 'clean confirmation URL in another tab')
  assert.equal(await cleanTab.evaluate('window.verificationPosts'), 0)
  await cleanTab.close()
  const expiredTab = await openTab(first)
  await expiredTab.wait(loginForm, 'verification sign-in before aging browser continuation')
  await expiredTab.evaluate(`sessionStorage.setItem('njit:verification-link',
    JSON.stringify({ ...JSON.parse(${storedLink}), expiresAt: Date.now() - 1 }))`)
  await cdp('Page.reload', {}, expiredTab.session)
  await expiredTab.wait(text('main', 'Your verification session expired'), 'recovery after continuation expiry')
  await expiredTab.wait(`${storedLink} === null`, 'expired token cleared from storage')
  await expiredTab.close()
  await reload()
  await waitPage(text('main', 'Log in with the account that received'), 'verification login after refresh')
  assert.equal(await evaluate('window.verificationPosts'), 0)
  await login(other, confirmedPage)
  assert.ok(await evaluate(text('main strong', other)))
  await expectInvalid()
  assert.equal(await verified(), false)
  await followLink(requiredPath)
  await verificationRequired()
  assert.ok(await evaluate("!button('Resend verification email').disabled"))
  await navigate(first)
  await confirmedPage()
  await click('Use a different account')
  await login(email, confirmedPage)
  assert.ok(await evaluate(text('main strong', email)))
  assert.equal(await evaluate('window.verificationPosts'), 0, 'Login did not submit verification')
  await reload()
  await confirmedPage()
  assert.equal(await evaluate('window.verificationPosts'), 0)
  assert.equal(await verified(), false)
  console.log('PASS tab-scoped continuation, expiry recovery, login and confirmation refreshes, explicit confirmation and account switching')

  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
  await send('Network.setBlockedURLs', { urls: [`${origin}/api/auth/verify-email`] })
  await click('Verify email')
  await waitPage(text('[role=alert]', 'Unable to verify'), 'verification network failure')
  await send('Network.setBlockedURLs', { urls: [] })
  assert.equal(await verified(), false)

  await followLink(requiredPath)
  await verificationRequired()
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
  const resend = "document.querySelector('main button')"
  const coolingDown = `${resend}.disabled && /Resend available in \\d+s/.test(${resend}.textContent)`
  await waitPage(coolingDown, 'remaining registration cooldown after navigation')
  sql('UPDATE EmailVerificationTokens SET issued_at = UTC_TIMESTAMP(6) - INTERVAL 61 SECOND WHERE email = ?', [email])
  await reload()
  await verificationRequired()
  await send('Network.setBlockedURLs', { urls: [`${origin}/api/auth/resend-verification`] })
  await click('Resend verification email')
  await waitPage(text('[role=alert]', 'Unable to request'), 'resend network failure')
  await send('Network.setBlockedURLs', { urls: [] })
  // The open page has a stale session snapshot, so the API must enforce the new cooldown.
  sql('UPDATE EmailVerificationTokens SET issued_at = UTC_TIMESTAMP(6) WHERE email = ?', [email])
  await click('Resend verification email')
  await waitPage(coolingDown, 'the actual Retry-After cooldown')
  const cooldownLabel = await evaluate(`${resend}.textContent`)
  await waitPage(`${resend}.textContent !== ${JSON.stringify(cooldownLabel)}`,
    'the cooldown countdown')

  // Age the fixture issuance instead of waiting an hour or sleeping through the cooldown.
  sql(`UPDATE EmailVerificationTokens SET issued_at = UTC_TIMESTAMP(6) - INTERVAL 1 HOUR,
    expires_at = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE email = ?`, [email])
  await navigate(first)
  await confirmedPage()
  await expectInvalid()
  assert.ok(await evaluate(text('main a', 'Request a new verification email')))
  // Make the past issuance live again so that the next rejection tests supersession alone.
  sql('UPDATE EmailVerificationTokens SET expires_at = UTC_TIMESTAMP(6) + INTERVAL 30 MINUTE WHERE email = ?', [email])
  await followLink(requiredPath)
  await verificationRequired()
  await click('Resend verification email')
  await waitPage(text('[role=status]', 'Verification email queued'), 'resend accepted')
  await waitPage(coolingDown, 'cooldown immediately after successful resend')
  const successLabel = await evaluate(`${resend}.textContent`)
  await waitPage(`${resend}.textContent !== ${JSON.stringify(successLabel)} && ${text('[role=status]', 'Verification email queued')}`,
    'countdown with queued confirmation still visible')
  await reload()
  await verificationRequired()
  await waitPage(coolingDown, 'cooldown restored after a successful resend and reload')
  await waitPage(text('[role=status]', 'Verification email queued'), 'queued confirmation restored after reload')
  const replacement = await verificationLink(2)
  assert.ok(replacement !== first, 'Resend issued a different link')
  await navigate(first)
  await confirmedPage()
  await expectInvalid()
  console.log('PASS network failures, server resend cooldown, delivery of replacement, expiry and supersession')

  await navigate(replacement)
  await confirmedPage()
  const verificationTab = await openTab(deepLink)
  await verificationTab.wait(requiredForm, 'restricted session in a second tab')
  const requiredDocument = await verificationTab.evaluate('performance.timeOrigin')
  sql('UPDATE EmailVerificationTokens SET issued_at = UTC_TIMESTAMP(6) - INTERVAL 61 SECOND WHERE email = ?', [email])
  await followLink(requiredPath)
  await reload()
  await verificationRequired()
  assert.equal(await evaluate("document.querySelector('main details').open"), false)
  assert.equal(await evaluate("document.getElementById('correct-email').checkVisibility()"), false)
  const pressKey = async (key, code, windowsVirtualKeyCode) => {
    const event = { key, code, windowsVirtualKeyCode }
    await send('Input.dispatchKeyEvent', {
      ...event, type: 'keyDown', ...(key === 'Enter' ? { text: '\r' } : {}),
    })
    await send('Input.dispatchKeyEvent', { ...event, type: 'keyUp' })
  }
  await evaluate("button('Check verification status').focus()")
  await pressKey('Tab', 'Tab', 9)
  assert.equal(await evaluate('document.activeElement.textContent.trim()'), 'Wrong email address?')
  await pressKey('Enter', 'Enter', 13)
  await waitPage("document.querySelector('main details').open && document.getElementById('correct-email').checkVisibility()", 'keyboard opening of the correction disclosure')
  await pressKey('Tab', 'Tab', 9)
  assert.equal(await evaluate('document.activeElement.id'), 'correct-email')
  assert.equal(await evaluate('document.activeElement.labels[0].textContent'), 'New email address')
  const editEmail = address => evaluate(`fill('correct-email', ${JSON.stringify(address)}); button('Update email and send link').click()`)
  await editEmail('student..alias@example.invalid')
  await waitPage(text('#correct-email-error', 'Enter a single email address'), 'field-level email correction validation')
  assert.equal(await evaluate("document.getElementById('correct-email-error').checkVisibility()"), true)
  assert.ok(await evaluate(text('main strong', email)))
  await editEmail(other)
  await waitPage(text('#correct-email-error', 'already in use'), 'duplicate correction validation')
  await editEmail(correctedEmail)
  await waitPage(text('[role=status]', 'Email address updated'), 'successful correction')
  await waitPage(coolingDown, 'shared cooldown after email correction')
  await verificationTab.wait(text('main strong', correctedEmail), 'corrected address in the second tab')
  await verificationTab.wait(coolingDown, 'shared cooldown in the second tab')
  assert.ok(await evaluate(text('main strong', correctedEmail)))
  assert.equal(await verificationTab.evaluate('performance.timeOrigin'), requiredDocument)
  const correctedLink = await verificationLink(1, correctedEmail)
  await navigate(replacement)
  await confirmedPage()
  await expectInvalid()
  assert.equal(await verified(), false)
  await navigate(correctedLink)
  await confirmedPage()
  assert.ok(await evaluate(text('main strong', correctedEmail)))
  console.log('PASS keyboard disclosure, visible field errors, cross-tab email correction, Mailpit delivery to the new address and rejection of the superseded link')

  const before = await evaluate('window.verificationPosts')
  await evaluate("window.holdVerification = true; button('Verify email').click()")
  await waitPage("button('Verifying…')?.disabled && button('Verifying…').getAttribute('aria-busy') === 'true'", 'pending confirmation')
  await evaluate("document.querySelector('main form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))")
  assert.equal(await evaluate('window.verificationPosts'), before + 1)
  await evaluate('window.releaseVerification(); window.holdVerification = false')
  await waitPage(atDeepLink, 'verification navigating directly to the intended protected destination')
  await verificationTab.wait(atDeepLink, 'verification automatically restoring the intended destination in another tab')
  assert.equal(await verificationTab.evaluate('performance.timeOrigin'), requiredDocument)
  await verificationTab.close()
  console.log('PASS verification unlocked a second tab without navigation or a reload there')
  const { user: verifiedUser } = (await request('/api/auth/me')).body
  assert.equal(verifiedUser.email_verified, true)
  assert.equal(verifiedUser.email_verification_required, false)
  assert.equal(sql('SELECT email_verified FROM Users WHERE email = ?', [correctedEmail])[0].email_verified, 1)
  await waitPage(`${storedLink} === null`, 'consumed verification token cleared from tab storage')
  await reload()
  await waitPage(atDeepLink, 'protected destination after refreshing following success')
  assert.ok(await evaluate("!document.body.textContent.includes('missing its token') && window.verificationPosts === 0"))
  assert.equal(await evaluate(`${title}.getAttribute('href')`), '/dashboard')
  await evaluate(`${title}.click()`)
  await dashboard()
  await navigate('/account')
  await waitPage("location.pathname === '/account' && Boolean(document.querySelector('main h1'))", 'the unlocked account page')
  await navigate(requiredPath)
  await dashboard()
  assert.equal(await evaluate("document.getElementById('correct-email')"), null)
  await click('Search Courses')
  await waitPage("Boolean(document.querySelector('#search-term option[value=\"202710\"]'))", 'search term')
  await evaluate("fill('search-term', '202710'); fill('search-department', 'CS')")
  await waitPage("Boolean(document.getElementById('department-option-CS'))", 'search department')
  await evaluate("document.getElementById('department-option-CS').click()")
  await evaluate("document.querySelector('button[type=submit]').click()")
  await waitPage("button('Add') && !button('Add').disabled", 'search result')
  await click('Add')
  await waitPage("Boolean(button('Added'))", 'added watch')
  await click('Watchlist')
  const notify = "document.querySelector('button[role=switch][aria-describedby=notify-help]')"
  await waitPage(`${notify} && !${notify}.disabled`, 'watchlist row')
  await evaluate(`${notify}.click()`)
  await waitPage(`${notify}.getAttribute('aria-checked') === 'true' && ${notify}.getAttribute('aria-busy') === 'false'`, 'saved Notify preference')

  await navigate(correctedLink)
  await waitPage(text('[role=status]', 'Your email is already verified'), 'previously used link for verified account')
  assert.ok(await evaluate("Boolean(button('Use a different account')) && window.verificationPosts === 0"))
  assert.ok(await evaluate(text('main a[href="/dashboard"]', 'Continue to dashboard')))
  console.log('PASS verification replaced the confirmation with its intended destination and used links offered recovery')

  await observe('OPEN', 28)
  const notification = await message('NJIT course section opened', 1, correctedEmail)
  assert.ok(notification.Text.includes('CRN: 12345'))
  console.log('PASS opted-in watch received a real course availability email after verification')

  await click('Use a different account')
  await login(other, confirmedPage)
  assert.ok(await evaluate(text('main strong', other)))
  await followLink(requiredPath)
  await verificationRequired()
  await waitPage(`${storedLink} === null`, 'abandoned link cleared after leaving verification')
  assert.ok(await evaluate(text('main strong', other)))
  assert.deepEqual(sql('SELECT email FROM EmailVerificationTokens WHERE email = ?', [other]), [])
  await click('Resend verification email')
  await waitPage(text('[role=status]', 'Verification email queued'), 'first verification email for an existing account')
  await message('Verify your NJIT Course Checker email', 1, other)
  assert.equal(await verified(), false)
  console.log('PASS an existing unverified account requested and received its first verification email')

  const remoteLink = await verificationLink(1, other)
  sql('UPDATE EmailVerificationTokens SET issued_at = UTC_TIMESTAMP(6) - INTERVAL 61 SECOND WHERE email = ?', [other])
  const resendTab = await openTab(requiredPath)
  await resendTab.wait(requiredForm, 'a second restricted tab for the resend conflict')
  // Prevent return events from revalidating before the explicit status and resend actions.
  const suppressReturnEvents = `window.addEventListener('focus', event => event.stopImmediatePropagation(), true)
    document.addEventListener('visibilitychange', event => event.stopImmediatePropagation(), true)`
  await evaluate(suppressReturnEvents)
  await resendTab.evaluate(suppressReturnEvents)
  const { browserContextId } = await cdp('Target.createBrowserContext')
  const remote = await openTab(remoteLink, browserContextId)
  await login(other, () => remote.wait(confirmForm, 'verification on a separate browser profile'), remote.session)
  await remote.evaluate("button('Verify email').click()")
  await remote.wait("location.pathname === '/dashboard' && Boolean(button('Search Courses'))",
    'successful verification going directly to the dashboard in a separate browser profile')
  assert.ok(await evaluate(requiredForm))
  await click('Check verification status')
  await dashboard()
  await resendTab.evaluate("button('Resend verification email').click()")
  await resendTab.wait("location.pathname === '/dashboard' && Boolean(button('Search Courses'))",
    'resend conflict refreshing the stale verification page')
  await resendTab.close()
  await cdp('Target.disposeBrowserContext', { browserContextId })
  console.log('PASS manual status check found verification from a separate browser profile')
  console.log('PASS resend conflict refreshed a stale session and unlocked the dashboard')

  await navigate('/login')
  await login(correctedEmail, dashboard)
  await waitPage(watched, 'first account watchlist')
  const secondTab = await openTab('/dashboard')
  await secondTab.wait(watched, 'first account watchlist in a second tab')
  const watchlistDocument = await secondTab.evaluate('performance.timeOrigin')
  await secondTab.evaluate("window.holdWatchlist = true; button('Search Courses').click()")
  await secondTab.wait('Boolean(window.releaseWatchlist)', 'the old account response waiting to parse')
  await navigate('/login')
  await login(other, dashboard)
  await secondTab.wait(empty, 'the second account watchlist in the original tab')
  assert.equal(await secondTab.evaluate('performance.timeOrigin'), watchlistDocument)
  assert.equal(await secondTab.evaluate('window.releaseWatchlist()'), true, 'old account request was aborted')
  assert.ok(await secondTab.evaluate(`(${empty}) && !document.querySelector('tbody')?.textContent.includes('12345')`))

  // A cookie change outside the app sends no cross-tab message. A stale mutation
  // must still be rejected by the server, and returning to the tab reloads auth.
  const { user: otherUser } = (await request('/api/auth/me')).body
  assert.equal((await request('/api/auth/login', 'POST', { identifier: correctedEmail, password })).status, 200)
  await secondTab.evaluate("window.dispatchEvent(new Event('focus'))")
  await secondTab.wait(watched, 'watchlist revalidation on focus without a message')
  const stalePatch = await evaluate(`(async () => {
    const response = await fetch('/api/watchlist/${sql('SELECT id FROM Sections WHERE crn = ?', ['12345'])[0].id}', {
      method: 'PATCH', body: '{"notifications_enabled":false}',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'NJIT-Course-Checker',
        'X-Expected-User-Id': '${otherUser.id}' }
    })
    return { status: response.status, code: (await response.json()).code }
  })()`)
  assert.deepEqual(stalePatch, { status: 409, code: 'ACCOUNT_CHANGED' })
  assert.deepEqual(sql('SELECT user_id, notifications_enabled FROM Watchlists'), [
    { user_id: verifiedUser.id, notifications_enabled: 1 },
  ])
  assert.equal((await request('/api/auth/me')).body.user.id, verifiedUser.id)
  await secondTab.evaluate("button('Logout').click()")
  await waitPage(loginForm, 'logout propagating to the original tab')
  await secondTab.wait(loginForm, 'logout updating the originating tab')
  assert.equal(await secondTab.evaluate('performance.timeOrigin'), watchlistDocument)
  await secondTab.close()
  console.log('PASS cross-tab account switching and logout, focus revalidation, rejected stale mutation, and delayed watchlist response')

  await waitFor(() => sql("SELECT id FROM EmailOutbox WHERE status = 'pending' LIMIT 1").length === 0,
    'an empty pending outbox before the SMTP outage')
  deploy('stop', 'mailpit')
  await waitFor(async () => {
    const { status, body } = await request('/api/ready')
    return status === 503 && body.database === 'ready' && body.email === 'unavailable'
  }, 'readiness reporting the SMTP outage', 40000)
  await navigate('/register')
  await waitPage("Boolean(document.getElementById('register-confirm'))", 'registration form during the SMTP outage')
  await evaluate(`fill('register-username', 'readiness_fixture'); fill('register-email', 'readiness@example.invalid');
    fill('register-password', ${JSON.stringify(password)}); fill('register-confirm', ${JSON.stringify(password)});
    document.querySelector('button[type=submit]').click()`)
  await waitPage(`location.pathname === '/login' && ${text('[role=status]', 'Your verification email was queued. Delivery may be delayed. If your link expires, log in to request a new verification email.')}`,
    'Login warning during the SMTP outage')
  assert.deepEqual(await evaluate('window.registration'), {
    status: 201,
    body: { message: 'Account created. Please log in.', verification_email_queued: true, email_delivery_delayed: true },
  })
  console.log('PASS registration sets the delay flag and Login warns during a real SMTP outage')

  const frontend = deploy('ps', '-q', 'frontend').toString().trim()
  const emittedTokens = [first, replacement, correctedLink, remoteLink].map(link => new URL(link).hash.slice('#token='.length))
  for (const container of [frontend, backend]) {
    const logs = spawnSync('docker', ['logs', container], { encoding: 'utf8', timeout: 15000 })
    assert.equal(logs.status, 0)
    assert.ok(emittedTokens.every(token => !logs.stdout.includes(token) && !logs.stderr.includes(token)),
      'verification token absent from frontend and backend logs')
  }
  assert.deepEqual(errors, [])
} finally {
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill('SIGTERM')
    await Promise.race([exited, delay(5000, undefined, { ref: false })])
  }
}
