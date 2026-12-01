import { useEffect, useRef, useState } from 'react'
import { authRequest, useAuth } from '../auth'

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
  const [error, setError] = useState('')
  const [email, setEmail] = useState('')
  const [emailError, setEmailError] = useState('')
  const [seconds, setSeconds] = useState(0)
  const retryUntil = useRef(0)
  const inFlight = useRef(false)
  const coolingDown = seconds > 0

  useEffect(() => () => { inFlight.current = false }, [])

  useEffect(() => {
    if (!coolingDown) return
    const timer = setInterval(() => {
      setSeconds(Math.max(0, Math.ceil((retryUntil.current - Date.now()) / 1000)))
    }, 1000)
    return () => clearInterval(timer)
  }, [coolingDown])

  async function requestVerification(replacementEmail) {
    if (inFlight.current || Date.now() < retryUntil.current) return
    const correcting = replacementEmail !== undefined
    const action = correcting ? 'change-email' : 'resend-verification'
    inFlight.current = true
    setPending(action)
    setMessage('')
    setError('')
    setEmailError('')
    try {
      await authRequest(action, correcting ? { email: replacementEmail } : {}, user.id)
      if (correcting) await verificationChanged({ background: true })
      if (!inFlight.current) return
      if (correcting) setEmail('')
      setMessage(correcting
        ? 'Email address updated. Check your new inbox for the verification link.'
        : 'Verification email queued. Check your inbox.')
    } catch (failure) {
      if (!inFlight.current) return
      if (correcting && failure.fields?.email) setEmailError(failure.fields.email)
      else if (failure.status === 409 || failure.status === 401) await refresh()
      else if (failure.status === 429) {
        const now = Date.now()
        retryUntil.current = retryDeadline(failure.retryAfter, now)
        if (retryUntil.current) setSeconds(Math.ceil((retryUntil.current - now) / 1000))
        else setError('Too many requests. Please wait before trying again.')
      } else if (failure.status === 503) {
        setError('Email verification is currently unavailable. Please try again later.')
      } else if (failure.code === 'INVALID_STORED_EMAIL') {
        setError(failure.message)
      } else {
        setError(correcting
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
    setError('')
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
    <div className="flex min-h-[calc(100vh-80px)] items-center justify-center px-4 py-10">
      <section className="w-full max-w-[545px] space-y-5 rounded-xl bg-white p-6 shadow-sm sm:p-9">
        <h1 className="text-3xl font-bold">Verify your email to continue</h1>
        <p className="wrap-break-word">
          Check your inbox at <strong>{user.email}</strong> and open the verification link to unlock course search and your watchlist.
        </p>
        <div className="flex flex-wrap gap-3">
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
        {message && <p role="status" className="text-sm">{message}</p>}
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <form onSubmit={handleCorrection} noValidate className="space-y-3 border-t border-slate-200 pt-5">
          <label htmlFor="correct-email" className="block font-semibold">Correct your email address</label>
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
          {coolingDown && <p id="correct-email-cooldown" className="text-sm">Try again in {seconds}s.</p>}
          <button
            type="submit"
            disabled={Boolean(pending) || coolingDown}
            className="cursor-pointer rounded-md border border-slate-300 px-4 py-3 font-semibold hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending === 'change-email' ? 'Updating email…' : 'Update email and send link'}
          </button>
        </form>
      </section>
    </div>
  )
}
