import { test } from 'node:test'
import assert from 'node:assert/strict'
import { componentHarness, deferred } from './component-harness.mjs'

const user = { id: 1, username: 'settings_fixture', email: 'settings@example.invalid' }
const original = 'original fixture password'
const replacement = 'replacement fixture password'

async function settings(auth, globals = {}, props = {}) {
  const locations = []
  const harness = await componentHarness(() => assert.fail('Unexpected fetch'), { user, ...auth }, globals, {
    useNavigate: () => (...args) => locations.push(args),
  })
  const host = await harness.mount('../src/pages/Account.jsx', 'default', props)
  const element = id => host.find(node => node.props?.id === id)
  const button = label => host.find(node => node.type === 'button' && (node.props['aria-label'] === label || node.props.children.includes(label)))
  const fill = async (id, value) => { element(id).props.onChange({ target: { value } }); await host.flush() }
  const status = role => host.find(node => node.props?.role === role).props.children.join('')
  return { host, element, button, fill, status, locations }
}
const submit = { preventDefault() {} }

test('profile is read-only and the inline password form handles visibility, validation and success', async () => {
  const request = deferred()
  const sent = []
  const { host, element, button, fill, status } = await settings({ changePassword: values => { sent.push(values); return request.promise } })
  assert.equal(element('account-username').props.value, user.username)
  assert.equal(element('account-email').props.value, user.email)
  assert.equal(element('account-username').props.readOnly, true)
  assert.equal(element('account-email').props.readOnly, true)
  assert.equal(button('Change Password').props.disabled, true)
  const form = () => host.find(node => node.type === 'form')
  await fill('account-currentPassword', original)
  await fill('account-newPassword', replacement)
  await fill('account-confirmNewPassword', 'different')
  button('Show current password').props.onClick()
  button('Show new password').props.onClick()
  await host.flush()
  assert.equal(element('account-currentPassword').props.type, 'text')
  assert.equal(element('account-newPassword').props.type, 'text')
  assert.equal(element('account-confirmNewPassword').props.type, 'password')
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(status('alert'), 'Passwords do not match.')
  assert.equal(sent.length, 0)
  await fill('account-newPassword', 'short')
  await fill('account-confirmNewPassword', 'short')
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(status('alert'), 'Use 15–128 characters.')
  assert.equal(sent.length, 0)
  await fill('account-newPassword', replacement)
  await fill('account-confirmNewPassword', replacement)
  const pending = form().props.onSubmit(submit)
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(button('Changing password…').props.disabled, true)
  assert.equal(button('Changing password…').props['aria-busy'], true)
  assert.equal(sent.length, 1)
  assert.deepEqual({ ...sent[0] }, { currentPassword: original, newPassword: replacement, confirmNewPassword: replacement })
  request.resolve({ session: 'rotated' })
  await pending
  await host.flush()
  assert.equal(status('status'), 'Password changed successfully.')
  for (const name of ['currentPassword', 'newPassword', 'confirmNewPassword']) {
    assert.equal(element(`account-${name}`).props.value, '')
    assert.equal(element(`account-${name}`).props.type, 'password')
  }
  assert.equal(button('Change Password').props.disabled, true)
})

test('the change form presents backend feedback and redirects only when sign-in is required', async () => {
  let calls = 0
  const { host, element, fill, status, locations } = await settings({ async changePassword() {
    calls++
    if (calls === 1) throw Object.assign(new Error('Check the highlighted fields'), { status: 400, fields: { currentPassword: 'Current password is incorrect.' } })
    return { session: 'reauthenticate' }
  } })
  const form = () => host.find(node => node.type === 'form')
  await fill('account-currentPassword', original)
  await fill('account-newPassword', replacement)
  await fill('account-confirmNewPassword', replacement)
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(element('account-currentPassword').props['aria-invalid'], true)
  assert.equal(element('account-currentPassword').props.value, '')
  assert.equal(status('alert'), 'Current password is incorrect.')
  assert.equal(locations.length, 0)
  await fill('account-currentPassword', original)
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(locations[0][0], '/login')
  assert.equal(locations[0][1].state.passwordChanged, true)
})

async function confirmDeletion(deletionOnly) {
  const request = deferred()
  const sent = []
  const { host, element, button, fill, status, locations } = await settings({ deleteAccount(password) {
    sent.push(password)
    if (sent.length === 1) throw Object.assign(new Error('Check the highlighted fields'), { fields: { currentPassword: 'Current password is incorrect.' } })
    return request.promise
  } }, {}, { deletionOnly })
  if (deletionOnly) {
    assert.throws(() => element('account-newPassword'), /Element not found/)
    assert.throws(() => element('account-email'), /Element not found/)
    assert.equal(host.find(node => node.type === 'Link').props.to, '/verification-required')
  }
  const modal = () => host.find(node => node.type === 'dialog')
  let open, focused
  modal().props.ref.current = { showModal() { open = true }, close() { open = false; modal().props.onClose() } }
  button('Cancel').props.ref.current = { focus() { focused = 'cancel' } }
  button('Delete Account').props.ref.current = { focus() { focused = 'trigger' } }
  const form = () => modal().props.children.find(node => node.type === 'form')
  const confirm = () => form().props.children.at(-1).props.children[1]
  button('Delete Account').props.onClick()
  assert.equal(open, true)
  assert.equal(focused, 'cancel')
  assert.equal(confirm().props.disabled, true)
  await fill('delete-account-password', 'cancelled fixture password')
  button('Cancel').props.onClick()
  await host.flush()
  assert.equal(open, false)
  assert.equal(focused, 'trigger')
  assert.deepEqual(sent, [])
  assert.equal(element('delete-account-password').props.value, '')

  button('Delete Account').props.onClick()
  await fill('delete-account-password', 'incorrect')
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(open, true)
  assert.equal(status('alert'), 'Current password is incorrect.')
  await fill('delete-account-password', original)
  const deleting = form().props.onSubmit(submit)
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(confirm().props['aria-busy'], true)
  assert.equal(button('Cancel').props.disabled, true)
  let escapePrevented = false
  modal().props.onCancel({ preventDefault() { escapePrevented = true } })
  assert.equal(escapePrevented, true)
  request.resolve()
  await deleting
  await host.flush()
  assert.deepEqual(sent, ['incorrect', original])
  assert.equal(element('delete-account-password').props.value, '')
  assert.equal(locations[0][0], '/login')
  assert.equal(locations[0][1].replace, true)
}

test('deletion from account settings requires confirmation and handles pending, error and redirect', () => confirmDeletion(false))
test('deletion from verification requires confirmation and handles pending, error and redirect', () => confirmDeletion(true))

test('a server retry deadline blocks both actions through modal reopen and expires by elapsed time', async () => {
  let now = 1_000_000
  let tick
  let changes = 0
  let deletes = 0
  const { host, element, button, fill, status } = await settings({
    async changePassword() {
      if (++changes === 1) throw Object.assign(new Error('Too many attempts'), { status: 429, retryAfter: '857' })
      return { session: 'rotated' }
    },
    async deleteAccount() { deletes++ },
  }, {
    Date: class extends Date { static now() { return now } },
    setInterval(callback) { tick = callback; return 1 },
    clearInterval() { tick = undefined },
  })
  const form = () => host.find(node => node.type === 'form')
  const modal = () => host.find(node => node.type === 'dialog')
  const modalForm = () => modal().props.children.find(node => node.type === 'form')
  const confirm = () => modalForm().props.children.at(-1).props.children[1]
  let open = false
  modal().props.ref.current = {
    get open() { return open },
    showModal() { open = true },
    close() { open = false; modal().props.onClose() },
  }
  button('Cancel').props.ref.current = { focus() {} }
  button('Delete Account').props.ref.current = { focus() {} }

  const fillChange = async () => {
    await fill('account-currentPassword', original)
    await fill('account-newPassword', replacement)
    await fill('account-confirmNewPassword', replacement)
  }
  await fillChange()
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(status('timer'), 'Too many attempts. Try again in 14 minutes 17 seconds.')
  assert.equal(button('Change Password').props.disabled, true)
  assert.equal(element('account-newPassword').props.value, '')
  button('Delete Account').props.onClick()
  await host.flush()
  assert.equal(confirm().props.disabled, true)
  button('Cancel').props.onClick()
  button('Delete Account').props.onClick()
  now += 856_500
  tick()
  await host.flush()
  assert.equal(confirm().props.disabled, true)
  assert.equal(element('account-delete-cooldown').props.children.join(''), 'Too many attempts. Try again in 1 second.')
  await modalForm().props.onSubmit(submit)
  assert.equal(deletes, 0)
  button('Cancel').props.onClick()
  now += 500
  tick()
  await host.flush()
  assert.equal(tick, undefined)
  await fillChange()
  assert.equal(button('Change Password').props.disabled, false)
  await form().props.onSubmit(submit)
  await host.flush()
  assert.equal(changes, 2)
  assert.equal(status('status'), 'Password changed successfully.')
})
