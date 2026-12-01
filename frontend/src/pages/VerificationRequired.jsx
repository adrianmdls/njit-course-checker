import { useEffect, useRef, useState } from 'react'
import { authRequest, useAuth } from '../auth'

function retryDeadline(header, now) {
  if (!header) return 0
  const deadline = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header)
  return Number.isFinite(deadline) && deadline > now ? deadline : 0
}

export default function VerificationRequired() {
  const { user, refresh } = useAuth()
  const [pending, setPending] = useState(false)
  const [checking, setChecking] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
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

  async function handleResend() {
    if (inFlight.current || Date.now() < retryUntil.current) return
    inFlight.current = true
    setPending(true)
    setMessage('')
    setError('')
    try {
      await authRequest('resend-verification', {}, user.id)
      if (inFlight.current) setMessage('Verification email queued. Check your inbox.')
    } catch (failure) {
      if (!inFlight.current) return
      if (failure.status === 409 || failure.status === 401) await refresh()
      else if (failure.status === 429) {
        const now = Date.now()
        retryUntil.current = retryDeadline(failure.retryAfter, now)
        if (retryUntil.current) setSeconds(Math.ceil((retryUntil.current - now) / 1000))
        else setError('Too many requests. Please wait before trying again.')
      } else if (failure.status === 503) {
        setError('Email verification is currently unavailable. Please try again later.')
      } else {
        setError('Unable to request a verification email. Please try again.')
      }
    } finally {
      if (inFlight.current) {
        inFlight.current = false
        setPending(false)
      }
    }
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
            onClick={handleResend}
            disabled={pending || coolingDown}
            className="cursor-pointer rounded-md bg-[#D60000] px-4 py-3 font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending ? 'Sending request…' : coolingDown ? `Resend available in ${seconds}s` : 'Resend verification email'}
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
      </section>
    </div>
  )
}
