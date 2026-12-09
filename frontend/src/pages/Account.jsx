import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { Eye, EyeOff, ShieldCheck, TriangleAlert, UserRound } from 'lucide-react'
import { useAuth } from '../auth'
import { verificationRequiredPath } from '../authNavigation'

const emptyPasswords = { currentPassword: '', newPassword: '', confirmNewPassword: '' }
const passwordFields = [
  { name: 'currentPassword', label: 'Current Password', placeholder: 'Enter current password', autoComplete: 'current-password' },
  { name: 'newPassword', label: 'New Password', placeholder: 'Enter new password', autoComplete: 'new-password' },
  { name: 'confirmNewPassword', label: 'Confirm New Password', placeholder: 'Re-enter new password', autoComplete: 'new-password' },
]
const card = 'min-w-0 rounded-xl border p-4 shadow-sm sm:px-7 sm:py-5'
const row = 'grid min-w-0 gap-2 sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-x-5'
const cardHeading = 'flex items-center gap-3 border-b pb-3 text-xl font-bold sm:text-2xl'
const profileField = 'field min-h-10 resize-none border-slate-300 bg-slate-100 py-2 leading-6 wrap-anywhere [field-sizing:content]'

function passwordInput({ id, name, label, placeholder, autoComplete, value, onChange, visible, onToggle, pending, coolingDown, error, help }) {
  const describedBy = [help && `${id}-help`, error && `${id}-error`].filter(Boolean).join(' ')
  return (
    <div className="min-w-0">
      <div className="relative">
        <input id={id} name={name} type={visible ? 'text' : 'password'} className="field border-slate-400 pr-14"
          value={value} onChange={onChange} placeholder={placeholder} autoComplete={autoComplete}
          required readOnly={pending} disabled={coolingDown} aria-invalid={Boolean(error)} aria-describedby={describedBy || undefined} />
        <button type="button" disabled={pending || coolingDown} onClick={onToggle}
          aria-label={`${visible ? 'Hide' : 'Show'} ${label.toLowerCase()}`}
          className="action action-icon absolute inset-y-0.5 right-0.5 py-0">
          {visible ? <EyeOff size={20} aria-hidden="true" /> : <Eye size={20} aria-hidden="true" />}
        </button>
      </div>
      {help && <p id={`${id}-help`} className="mt-1 text-xs text-slate-600">{help}</p>}
      {error && <p id={`${id}-error`} role="alert" className="field-error mt-1">{error}</p>}
    </div>
  )
}

function requestError(failure, fallback) {
  return failure.status ? failure.message : fallback
}

function cooldownFeedback(id, seconds) {
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  const duration = [minutes && `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`,
    (remainder || !minutes) && `${remainder} ${remainder === 1 ? 'second' : 'seconds'}`].filter(Boolean).join(' ')
  return (
    <div className="feedback feedback-warning">
      <p id={id} role="timer">Too many attempts. Try again in {duration}.</p>
      <p role="status" className="sr-only">Too many attempts. Submission is temporarily unavailable. A countdown shows when to try again.</p>
    </div>
  )
}

export default function Account({ deletionOnly = false }) {
  const { user, changePassword, deleteAccount } = useAuth()
  const { state } = useLocation()
  const navigate = useNavigate()
  const [passwords, setPasswords] = useState(emptyPasswords)
  const [visiblePasswords, setVisiblePasswords] = useState({})
  const [passwordErrors, setPasswordErrors] = useState({})
  const [changeError, setChangeError] = useState('')
  const [changed, setChanged] = useState(false)
  const [deletePassword, setDeletePassword] = useState('')
  const [deletePasswordVisible, setDeletePasswordVisible] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [deleteFieldError, setDeleteFieldError] = useState('')
  const [pending, setPending] = useState(null)
  const [retryUntil, setRetryUntil] = useState(0)
  const [now, setNow] = useState(Date.now)
  const inFlight = useRef(false)
  const dialog = useRef(null)
  const deleteTrigger = useRef(null)
  const cancelButton = useRef(null)
  const changeReady = Object.values(passwords).every(Boolean)
  const secondsRemaining = Math.max(0, Math.ceil((retryUntil - now) / 1000))
  const coolingDown = secondsRemaining > 0

  useEffect(() => {
    if (!coolingDown) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [coolingDown])

  useEffect(() => {
    if (coolingDown && dialog.current?.open) cancelButton.current?.focus({ preventScroll: true })
  }, [coolingDown])

  function applyCooldown(failure) {
    if (failure.status !== 429) return false
    const receivedAt = Date.now()
    const header = failure.retryAfter ?? ''
    const deadline = /^\d+$/.test(header) ? receivedAt + Number(header) * 1000 : Date.parse(header)
    if (!Number.isFinite(deadline) || deadline <= receivedAt) return false
    setNow(receivedAt)
    setRetryUntil(deadline)
    return true
  }

  function resetPasswordChange() {
    setPasswords(emptyPasswords)
    setVisiblePasswords({})
    setPasswordErrors({})
    setChangeError('')
    setChanged(false)
  }

  async function submitPasswordChange(event) {
    event.preventDefault()
    if (inFlight.current || Date.now() < retryUntil || !changeReady) return
    const form = event.currentTarget
    setChanged(false)
    setChangeError('')
    const errors = {}
    const newLength = [...passwords.newPassword].length
    if ([...passwords.currentPassword].length > 128) errors.currentPassword = 'Use up to 128 characters.'
    if (newLength < 15 || newLength > 128) errors.newPassword = 'Use 15–128 characters.'
    else if (passwords.currentPassword === passwords.newPassword) errors.newPassword = 'Choose a password different from your current password.'
    if (passwords.newPassword !== passwords.confirmNewPassword) errors.confirmNewPassword = 'Passwords do not match.'
    const firstError = Object.keys(errors)[0]
    setPasswordErrors(errors)
    if (firstError) {
      form?.elements.namedItem(firstError)?.focus()
      return
    }
    setVisiblePasswords({})
    inFlight.current = true
    setPending('change')
    try {
      const result = await changePassword(passwords)
      resetPasswordChange()
      if (result.session === 'reauthenticate') {
        navigate('/login', { replace: true, state: { passwordChanged: true } })
      } else setChanged(true)
    } catch (failure) {
      if (applyCooldown(failure)) {
        resetPasswordChange()
      } else if (failure.fields) {
        setPasswordErrors(failure.fields)
        if (failure.fields.currentPassword) setPasswords(values => ({ ...values, currentPassword: '' }))
        form?.elements.namedItem(Object.keys(failure.fields)[0])?.focus()
      } else setChangeError(requestError(failure, 'Unable to change your password. Please try again.'))
    } finally {
      inFlight.current = false
      setPending(null)
    }
  }

  function resetDeletion() {
    setDeletePassword('')
    setDeletePasswordVisible(false)
    setDeleteError('')
    setDeleteFieldError('')
  }

  async function submitDeletion(event) {
    event.preventDefault()
    if (inFlight.current || Date.now() < retryUntil || !deletePassword) return
    const field = event.currentTarget?.elements.namedItem('currentPassword')
    setDeleteError('')
    setDeleteFieldError('')
    setDeletePasswordVisible(false)
    if ([...deletePassword].length > 128) {
      setDeleteFieldError('Use up to 128 characters.')
      field?.focus()
      return
    }
    inFlight.current = true
    field?.focus({ preventScroll: true })
    setPending('delete')
    try {
      await deleteAccount(deletePassword)
      resetDeletion()
      navigate('/login', { replace: true })
    } catch (failure) {
      resetDeletion()
      if (!applyCooldown(failure)) {
        if (failure.fields?.currentPassword) setDeleteFieldError(failure.fields.currentPassword)
        else setDeleteError(requestError(failure, 'Unable to delete your account. Please try again.'))
      }
    } finally {
      inFlight.current = false
      setPending(null)
    }
  }

  return (
    <div className="account-settings mx-auto w-full max-w-[892px] px-4 py-6 sm:py-8">
      <h1 className="text-center text-3xl font-bold sm:text-4xl">{deletionOnly ? 'Delete Account' : 'Account Settings'}</h1>
      {!deletionOnly && <p className="mt-2 text-center text-slate-700">Manage your account information and security preferences.</p>}

      <div className="mt-6 space-y-4 sm:mt-8 sm:space-y-5">
        {!deletionOnly && <section aria-labelledby="account-profile-heading" className={`${card} border-slate-200 bg-white`}>
          <h2 id="account-profile-heading" className={`${cardHeading} border-slate-200`}>
            <UserRound size={26} aria-hidden="true" /> Profile Information
          </h2>
          <div className="mt-4 space-y-3">
            <div className={row}>
              <label htmlFor="account-username" className="self-center font-semibold">Username</label>
              <textarea id="account-username" value={user.username} readOnly rows={2} className={profileField} />
            </div>
            <div className={row}>
              <label htmlFor="account-email" className="self-center font-semibold">Email Address</label>
              <textarea id="account-email" value={user.email} readOnly rows={2} className={profileField} />
            </div>
          </div>
        </section>}

        {!deletionOnly && <section aria-labelledby="account-security-heading" className={`${card} border-slate-200 bg-white`}>
          <h2 id="account-security-heading" className={`${cardHeading} border-slate-200`}>
            <ShieldCheck size={26} aria-hidden="true" /> Security
          </h2>
          <form method="post" className="mt-4 space-y-3" onSubmit={submitPasswordChange}>
            <input type="hidden" name="username" autoComplete="username" value={user.username} />
            {passwordFields.map(({ name, label, placeholder, autoComplete }) => (
              <div className={row} key={name}>
                <label htmlFor={`account-${name}`} className="font-semibold sm:pt-3">{label}</label>
                {passwordInput({
                  id: `account-${name}`, name, label, placeholder, autoComplete, value: passwords[name],
                  onChange: event => {
                    setPasswords(values => ({ ...values, [name]: event.target.value }))
                    setChanged(false)
                    setChangeError('')
                    setPasswordErrors(errors => ({ ...errors, [name]: undefined,
                      ...(name === 'newPassword' && { confirmNewPassword: undefined }) }))
                  },
                  visible: Boolean(visiblePasswords[name]),
                  onToggle: () => setVisiblePasswords(values => ({ ...values, [name]: !values[name] })),
                  pending: pending === 'change', coolingDown, error: passwordErrors[name],
                  help: name === 'newPassword' ? '15–128 characters.' : undefined,
                })}
              </div>
            ))}
            {(changeError || changed || coolingDown) && (
              <div className={row}>
                <div className="sm:col-start-2">
                  {changeError && <p role="alert" className="feedback feedback-error">{changeError}</p>}
                  {changed && <p role="status" className="feedback feedback-success">Password changed successfully.</p>}
                  {coolingDown && cooldownFeedback('account-change-cooldown', secondsRemaining)}
                </div>
              </div>
            )}
            <div className="flex justify-end border-t border-slate-200 pt-4">
              <button type="submit" disabled={Boolean(pending) || coolingDown || !changeReady}
                aria-busy={pending === 'change'}
                aria-describedby={coolingDown ? 'account-change-cooldown' : undefined}
                className="action action-primary">
                {pending === 'change' ? 'Changing password…' : 'Change Password'}
              </button>
            </div>
          </form>
        </section>}

        <section aria-labelledby={deletionOnly ? undefined : 'account-danger-heading'} className={`${card} border-red-200 bg-red-50`}>
          {!deletionOnly && <h2 id="account-danger-heading" className={`${cardHeading} border-red-200 text-njit`}>
            <TriangleAlert size={26} aria-hidden="true" /> Danger Zone
          </h2>}
          <div className={`${deletionOnly ? '' : 'mt-4 '}flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between`}>
            <div>
              {!deletionOnly && <h3 className="font-bold">Delete Account</h3>}
              <p className="text-slate-700">Permanently delete your account, watchlist, and notification preferences.</p>
            </div>
            <button ref={deleteTrigger} type="button" disabled={Boolean(pending)}
              onClick={() => {
                resetPasswordChange()
                resetDeletion()
                dialog.current.showModal()
                cancelButton.current.focus({ preventScroll: true })
              }}
              className="action action-primary shrink-0 self-end sm:self-auto">Delete Account</button>
          </div>
        </section>
        {deletionOnly && <Link to={verificationRequiredPath} state={state} className="action action-secondary">
          Back to email verification
        </Link>}
      </div>

      <dialog ref={dialog} aria-labelledby="delete-account-heading" aria-describedby="delete-account-description"
        onCancel={event => { if (inFlight.current) event.preventDefault() }}
        onKeyDown={event => { if (event.key === 'Escape' && inFlight.current) event.preventDefault() }}
        onClose={() => {
          if (dialog.current?.open) return
          resetDeletion()
          deleteTrigger.current?.focus()
        }}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-slate-200 bg-white p-5 text-[#0B1733] shadow-lg backdrop:bg-slate-950/50 sm:p-6">
        <h2 id="delete-account-heading" className="text-xl font-bold">Delete your account?</h2>
        <p id="delete-account-description" className="mt-2 text-slate-700">
          This permanently deletes your account, watchlist, and notification preferences. This cannot be undone.
        </p>
        <form method="post" className="mt-4 space-y-3" onSubmit={submitDeletion}>
          <input type="hidden" name="username" autoComplete="username" value={user.username} />
          <div>
            <label htmlFor="delete-account-password" className="mb-2 block font-semibold">Current Password</label>
            {passwordInput({
              id: 'delete-account-password', name: 'currentPassword', label: 'Current Password', placeholder: 'Enter current password',
              autoComplete: 'current-password', value: deletePassword, visible: deletePasswordVisible,
              onChange: event => {
                setDeletePassword(event.target.value)
                setDeleteError('')
                setDeleteFieldError('')
              },
              onToggle: () => setDeletePasswordVisible(value => !value),
              pending: pending === 'delete', coolingDown, error: deleteFieldError,
            })}
          </div>
          {deleteError && <p role="alert" className="feedback feedback-error">{deleteError}</p>}
          {coolingDown && cooldownFeedback('account-delete-cooldown', secondsRemaining)}
          <div className="flex flex-wrap justify-end gap-2">
            <button ref={cancelButton} type="button" disabled={pending === 'delete'} onClick={() => dialog.current.close()}
              className="action action-secondary focus-visible:border-transparent">Cancel</button>
            <button type="submit" disabled={Boolean(pending) || coolingDown || !deletePassword} aria-busy={pending === 'delete'}
              aria-describedby={coolingDown ? 'account-delete-cooldown' : undefined}
              className="action action-primary">{pending === 'delete' ? 'Deleting account…' : 'Delete Account'}</button>
          </div>
        </form>
      </dialog>
    </div>
  )
}
