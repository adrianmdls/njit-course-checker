import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { Mail } from 'lucide-react'
import { authRequest, useAuth } from '../auth'

const queuedFeedback = 'Verification email queued. It may take a moment to arrive.'

function retryDeadline(header, now) {
  if (!header) return 0
  const deadline = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header)
  return Number.isFinite(deadline) && deadline > now ? deadline : 0
}

export default function VerificationRequired() {
  const { user, refresh, verificationChanged } = useAuth()
  const { state } = useLocation()
  const [pending, setPending] = useState('')
  const [checking, setChecking] = useState(false)
  const [message, setMessage] = useState('')
  const [queuedMessage, setQueuedMessage] = useState('')
  const [error, setError] = useState(null)
  const [email, setEmail] = useState('')
  const [emailError, setEmailError] = useState('')
  const [now, setNow] = useState(Date.now)
  const [retryUntil, setRetryUntil] = useState(0)
  const inFlight = useRef(false)
  const correctionDetails = useRef(null)
  const sessionDeadline = user.verificationCooldownUntil ?? 0
  const sessionCheckedAt = sessionDeadline - (user.verification_cooldown_ms ?? 0)
  const deadline = Math.max(sessionDeadline, retryUntil)
  const clock = Math.max(now, sessionCheckedAt)
  const seconds = Math.max(0, Math.ceil((deadline - clock) / 1000))
  const queueStatus = queuedMessage || (sessionDeadline > clock ? queuedFeedback : '')
  const coolingDown = seconds > 0

  useEffect(() => () => { inFlight.current = false }, [])

  useEffect(() => {
    if (!coolingDown) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [coolingDown])

  const deliveryDelayed = user.email_delivery_delayed === true
  useEffect(() => {
    if (!deliveryDelayed) return
    const timer = setInterval(() => refresh(false, { background: true }), 15000)
    return () => clearInterval(timer)
  }, [deliveryDelayed, refresh])

  async function requestVerification(replacementEmail) {
    if (inFlight.current || Date.now() < deadline) return
    const correcting = replacementEmail !== undefined
    const action = correcting ? 'change-email' : 'resend-verification'
    inFlight.current = true
    setPending(action)
    setMessage('')
    setQueuedMessage('')
    setError(null)
    setEmailError('')
    try {
      const data = await authRequest(action, correcting ? { email: replacementEmail } : {}, user.id)
      if (inFlight.current) {
        const receivedAt = Date.now()
        setNow(receivedAt)
        setRetryUntil(receivedAt + data.verification_cooldown_ms)
        if (correcting) setEmail('')
        setQueuedMessage(correcting
          ? 'Email address updated. A verification email was queued for your new address.'
          : queuedFeedback)
      }
      await verificationChanged({ background: true })
    } catch (failure) {
      if (!inFlight.current) return
      if (correcting && correctionDetails.current) correctionDetails.current.open = true
      const reportError = message => setError({ message, correcting })
      if (correcting && failure.fields?.email) setEmailError(failure.fields.email)
      else if (failure.status === 409 || failure.status === 401) await refresh()
      else if (failure.status === 429) {
        const now = Date.now()
        const retryAt = retryDeadline(failure.retryAfter, now)
        setNow(now)
        setRetryUntil(retryAt)
        if (!retryAt) reportError('Too many requests. Please wait before trying again.')
      } else if (failure.status === 503) {
        reportError('Email verification is currently unavailable. Please try again later.')
      } else if (failure.code === 'INVALID_STORED_EMAIL') {
        reportError(failure.message)
      } else {
        reportError(correcting
          ? 'Unable to update your email address. Please try again.'
          : 'Unable to request a verification email. Please try again.')
      }
    } finally {
      if (inFlight.current) {
        inFlight.current = false
        setPending('')
      }
    }
  }

  function handleCorrection(event) {
    event.preventDefault()
    return requestVerification(email)
  }

  async function handleCheckStatus() {
    setChecking(true)
    setMessage('')
    setError(null)
    try {
      const current = await refresh(false, { background: true })
      if (current?.id === user.id && current.email_verification_required) {
        setMessage('Your email is still unverified.')
      }
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="auth-layout">
      <section className="auth-card max-w-md space-y-5">
        <div className="space-y-3 text-center">
          <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-red-50 text-[#D60000]">
            <Mail size={24} aria-hidden="true" />
          </div>
          <h1 className="text-2xl font-bold">Verify your email</h1>
          <p className="text-sm text-slate-700">
            Open the verification link sent to
            <strong className="block wrap-anywhere text-slate-900">{user.email}</strong>
          </p>
          <p className="text-sm text-slate-600">If you don’t see the email, check your spam or junk folder.</p>
        </div>
        <div className="grid gap-2">
          <button
            type="button"
            onClick={() => requestVerification()}
            disabled={Boolean(pending) || coolingDown}
            aria-busy={pending === 'resend-verification'}
            className="action action-primary"
          >
            {pending === 'resend-verification' ? 'Sending request…' : coolingDown ? `Resend available in ${seconds}s` : 'Resend verification email'}
          </button>
          <button
            type="button"
            onClick={handleCheckStatus}
            disabled={checking}
            aria-busy={checking}
            className="action action-secondary"
          >
            {checking ? 'Checking…' : 'Check verification status'}
          </button>
        </div>
        {queueStatus && <p role="status" className="feedback feedback-success">{queueStatus}</p>}
        {deliveryDelayed && (
          <p role="status" className="feedback feedback-warning">
            Delivery may be delayed. If your link expires, request a new verification email.
          </p>
        )}
        {message && <p role="status" className="feedback">{message}</p>}
        {error && !error.correcting && <p role="alert" className="feedback feedback-error">{error.message}</p>}
        <details ref={correctionDetails} className="border-t border-slate-200 pt-2">
          <summary className="min-h-11 cursor-pointer rounded-sm py-3 text-sm font-semibold text-slate-700 hover:text-slate-900">
            Wrong email address?
          </summary>
          <form onSubmit={handleCorrection} noValidate className="mt-3 space-y-3">
            <label htmlFor="correct-email" className="block text-sm font-semibold">New email address</label>
            <input
              id="correct-email"
              type="email"
              autoComplete="email"
              placeholder="name@example.com"
              value={email}
              onChange={event => { setEmail(event.target.value); setEmailError('') }}
              aria-invalid={Boolean(emailError)}
              aria-describedby={[emailError && 'correct-email-error', coolingDown && 'correct-email-cooldown'].filter(Boolean).join(' ') || undefined}
              required
              className="field"
            />
            {emailError && <p id="correct-email-error" role="alert" className="field-error">{emailError}</p>}
            {error?.correcting && <p role="alert" className="feedback feedback-error">{error.message}</p>}
            {coolingDown && <p id="correct-email-cooldown" className="text-sm">Try again in {seconds}s.</p>}
            <button
              type="submit"
              disabled={Boolean(pending) || coolingDown}
              aria-busy={pending === 'change-email'}
              className="action action-secondary w-full"
            >
              {pending === 'change-email' ? 'Updating email…' : 'Update email and send link'}
            </button>
          </form>
        </details>
        <Link to="/delete-account" state={state} className="block text-sm font-semibold text-njit underline">
          Delete your account
        </Link>
      </section>
    </div>
  )
}
