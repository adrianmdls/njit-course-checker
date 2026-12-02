import { useEffect, useRef, useState } from 'react'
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
    <div className="flex items-center justify-center px-4 py-8 sm:min-h-[calc(100vh-80px)] sm:py-10">
      <section className="w-full max-w-md space-y-5 rounded-xl bg-white p-6 shadow-sm sm:p-8">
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
            className="cursor-pointer rounded-md bg-[#D60000] px-4 py-3 font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending === 'resend-verification' ? 'Sending request…' : coolingDown ? `Resend available in ${seconds}s` : 'Resend verification email'}
          </button>
          <button
            type="button"
            onClick={handleCheckStatus}
            disabled={checking}
            className="cursor-pointer rounded-md border border-slate-300 px-4 py-3 font-semibold hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {checking ? 'Checking…' : 'Check verification status'}
          </button>
        </div>
        {queueStatus && <p role="status" className="text-sm">{queueStatus}</p>}
        {deliveryDelayed && (
          <p role="status" className="text-sm">
            Verification email delivery is delayed. If your link expires before it arrives, request a new email once delivery resumes.
          </p>
        )}
        {message && <p role="status" className="text-sm">{message}</p>}
        {error && !error.correcting && <p role="alert" className="text-sm text-red-600">{error.message}</p>}
        <details ref={correctionDetails} className="border-t border-slate-200 pt-4">
          <summary className="cursor-pointer rounded-sm py-1 text-sm font-semibold text-slate-700 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D60000]">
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
              className="w-full rounded-md border border-slate-300 px-4 py-3 outline-none focus:border-red-600 focus:ring-2 focus:ring-red-100"
            />
            {emailError && <p id="correct-email-error" role="alert" className="text-sm text-red-600">{emailError}</p>}
            {error?.correcting && <p role="alert" className="text-sm text-red-600">{error.message}</p>}
            {coolingDown && <p id="correct-email-cooldown" className="text-sm">Try again in {seconds}s.</p>}
            <button
              type="submit"
              disabled={Boolean(pending) || coolingDown}
              className="w-full cursor-pointer rounded-md border border-slate-300 px-4 py-3 font-semibold hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {pending === 'change-email' ? 'Updating email…' : 'Update email and send link'}
            </button>
          </form>
        </details>
      </section>
    </div>
  )
}
