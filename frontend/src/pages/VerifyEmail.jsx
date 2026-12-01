import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useNavigate, useOutletContext } from 'react-router'
import { authRequest, useAuth } from '../auth'
import { authDestination, verificationRequiredPath } from '../authNavigation'

const primaryButton = 'cursor-pointer rounded-md bg-[#D60000] px-4 py-3 font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60'
const textButton = 'font-semibold text-[#0B1733] hover:text-red-700 hover:underline'

export default function VerifyEmail() {
  const { link, clearLink, linkProblem, returnTo } = useOutletContext()
  const { user, loading, error: sessionError, refresh, logout, verificationChanged } = useAuth()
  const navigate = useNavigate()
  const [pending, setPending] = useState(false)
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
    setPending(true)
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
        setPending(false)
      }
    }
  }

  async function handleSwitch() {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError('')
    try {
      await logout()
      if (!token && inFlight.current) navigate('/login', { replace: true, state: { returnTo } })
    } catch {
      if (inFlight.current) setError('Unable to sign out. Please try again.')
    } finally {
      if (inFlight.current) {
        inFlight.current = false
        setPending(false)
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
    <button type="button" disabled={pending} onClick={handleSwitch} className={`${textButton} disabled:opacity-60`}>
      Use a different account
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
    <div className="flex min-h-[calc(100vh-80px)] items-center justify-center px-4 py-10">
      <section className="w-full max-w-[545px] space-y-5 rounded-xl bg-white p-6 shadow-sm sm:p-9">
        <h1 className="text-3xl font-bold">Verify your email</h1>
        {loading || (completed && pending && !sessionError) ? (
          <p role="status">Checking session…</p>
        ) : sessionError ? (
          <>
            <p role="alert">{sessionError}</p>
            <button type="button" onClick={() => refresh()} className={textButton}>Retry</button>
          </>
        ) : accountVerified ? (
          <>
            <p role="status">Your email is already verified.</p>
            {token && <p>If the link was sent to another account, switch accounts to use it.</p>}
            <div className="flex flex-wrap items-center gap-4">
              <Link to="/dashboard" className={primaryButton}>Continue to dashboard</Link>
              {continuePath !== '/dashboard' && <Link to={continuePath} className={textButton}>Continue to requested page</Link>}
              {switchButton}
            </div>
          </>
        ) : completed ? (
          <>
            <p role="status">Email verified. Refresh your session to continue.</p>
            <button type="button" onClick={() => refresh()} className={textButton}>Refresh session</button>
          </>
        ) : !token || rejected ? (
          <>
            <p role="alert">{linkError}</p>
            <div className="flex flex-wrap items-center gap-4">
              {recoveryLink}
              {switchButton}
            </div>
          </>
        ) : (
          <form onSubmit={handleVerify} className="space-y-4">
            <p className="break-words">Signed in as <strong>{user.email}</strong>. Use the account that received the verification email.</p>
            <div className="flex flex-wrap items-center gap-4">
              <button type="submit" disabled={pending} className={primaryButton}>Verify email</button>
              {switchButton}
            </div>
            <Link to={continuePath} state={{ returnTo }} className={textButton}>
              {user.email_verification_required ? 'Back to email verification' : 'Go to dashboard'}
            </Link>
          </form>
        )}
        {error && <p role="alert" className="text-red-600">{error}</p>}
      </section>
    </div>
  )
}
