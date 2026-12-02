import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useNavigate, useOutletContext } from 'react-router'
import { authRequest, useAuth } from '../auth'
import { authDestination, verificationRequiredPath } from '../authNavigation'

const primaryButton = 'action action-primary'
const textButton = 'action action-inline justify-start text-left'

export default function VerifyEmail() {
  const { link, clearLink, linkProblem, returnTo } = useOutletContext()
  const { user, loading, error: sessionError, refresh, logout, verificationChanged } = useAuth()
  const navigate = useNavigate()
  const [pending, setPending] = useState('')
  const [completed, setCompleted] = useState(false)
  const [rejected, setRejected] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const token = link?.token
  const accountVerified = user?.email_verified === true && !user.email_verification_required
  const continuePath = authDestination(user, returnTo)

  useEffect(() => () => { inFlight.current = false }, [])

  async function handleVerify(event) {
    event.preventDefault()
    if (!token || inFlight.current) return
    if (Date.now() >= link.expiresAt) {
      clearLink()
      return
    }
    inFlight.current = true
    setPending('verify')
    setError('')
    try {
      await authRequest('verify-email', { token }, user.id)
      if (inFlight.current) setCompleted(true)
      clearLink()
      await verificationChanged()
    } catch (failure) {
      if (!inFlight.current) return
      if (failure.status === 401 || failure.code === 'ACCOUNT_CHANGED') await refresh()
      else if (failure.status === 400) setRejected(true)
      else if (failure.status === 503) setError('Email verification is currently unavailable. Please try again later.')
      else setError('Unable to verify your email. Please try again.')
    } finally {
      if (inFlight.current) {
        inFlight.current = false
        setPending('')
      }
    }
  }

  async function handleSwitch() {
    if (inFlight.current) return
    inFlight.current = true
    setPending('switch')
    setError('')
    try {
      await logout()
      if (!token && inFlight.current) navigate('/login', { replace: true, state: { returnTo } })
    } catch {
      if (inFlight.current) setError('Unable to sign out. Please try again.')
    } finally {
      if (inFlight.current) {
        inFlight.current = false
        setPending('')
      }
    }
  }

  if (!loading && !sessionError) {
    if (completed && accountVerified) return <Navigate to={continuePath} replace />
    if ((token || completed) && !user) {
      return <Navigate to="/login" replace state={{ verification: link?.id, returnTo }} />
    }
  }

  const switchButton = user && (
    <button type="button" disabled={Boolean(pending)} aria-busy={pending === 'switch'} onClick={handleSwitch} className={textButton}>
      {pending === 'switch' ? 'Signing out…' : 'Use a different account'}
    </button>
  )
  const recoveryLink = (
    <Link to={user?.email_verification_required ? verificationRequiredPath : continuePath} state={{ returnTo }} className={textButton}>
      {user?.email_verification_required ? 'Request a new verification email' : user ? 'Go to dashboard' : 'Log in to request a new link'}
    </Link>
  )
  const linkError = rejected ? 'This link is invalid or expired. It may have been replaced or already used. Open the latest email or switch to the account that received it.'
    : linkProblem === 'malformed' ? 'This verification link is malformed. Open the full link from your latest email.'
    : linkProblem === 'expired' ? 'Your verification session expired. Reopen the link from your latest email.'
    : 'This verification link is missing its token. Open the full link from your latest email.'

  return (
    <div className="auth-layout">
      <section className="auth-card max-w-[545px] space-y-5">
        <h1 className="text-3xl font-bold">Verify your email</h1>
        {loading || (completed && pending && !sessionError) ? (
          <p role="status" className="feedback">Checking session…</p>
        ) : sessionError ? (
          <>
            <p role="alert" className="feedback feedback-error">{sessionError}</p>
            <button type="button" onClick={() => refresh()} className="action action-secondary">Retry</button>
          </>
        ) : accountVerified ? (
          <>
            <p role="status" className="feedback feedback-success">Your email is already verified.</p>
            {token && <p>If the link was sent to another account, switch accounts to use it.</p>}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Link to="/dashboard" className={primaryButton}>Continue to dashboard</Link>
              {continuePath !== '/dashboard' && <Link to={continuePath} className={textButton}>Continue to requested page</Link>}
              {switchButton}
            </div>
          </>
        ) : completed ? (
          <>
            <p role="status" className="feedback feedback-success">Email verified. Refresh your session to continue.</p>
            <button type="button" onClick={() => refresh()} className="action action-secondary">Refresh session</button>
          </>
        ) : !token || rejected ? (
          <>
            <p role="alert" className="feedback feedback-error">{linkError}</p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {recoveryLink}
              {switchButton}
            </div>
          </>
        ) : (
          <form onSubmit={handleVerify} className="space-y-4">
            <p className="wrap-anywhere">Signed in as <strong>{user.email}</strong>. Use the account that received the verification email.</p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <button type="submit" disabled={Boolean(pending)} aria-busy={pending === 'verify'} className={`${primaryButton} min-w-34`}>
                {pending === 'verify' ? 'Verifying…' : 'Verify email'}
              </button>
              {switchButton}
            </div>
            <Link to={continuePath} state={{ returnTo }} className={textButton}>
              {user.email_verification_required ? 'Back to email verification' : 'Go to dashboard'}
            </Link>
          </form>
        )}
        {error && <p role="alert" className="feedback feedback-error">{error}</p>}
      </section>
    </div>
  )
}
