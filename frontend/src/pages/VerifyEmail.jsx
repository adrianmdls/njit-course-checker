import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useOutletContext } from 'react-router'
import { authRequest, useAuth, verificationRequiredPath } from '../auth'

const primaryButton = 'cursor-pointer rounded-md bg-[#D60000] px-4 py-3 font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60'
const textButton = 'font-semibold text-[#0B1733] hover:text-red-700 hover:underline'

export default function VerifyEmail() {
  const { link, clearLink } = useOutletContext()
  const { user, loading, error: sessionError, refresh, logout, verificationChanged } = useAuth()
  const [pending, setPending] = useState(false)
  const [verified, setVerified] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const token = link?.token
  const restricted = !verified && user?.email_verification_required
  const returnPath = restricted ? verificationRequiredPath : user || loading || verified ? '/dashboard' : '/login'
  const returnLabel = restricted ? 'Back to email verification' : returnPath === '/dashboard' ? 'Go to dashboard' : 'Log in'

  useEffect(() => () => { inFlight.current = false }, [])

  async function handleVerify(event) {
    event.preventDefault()
    if (!token || inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError('')
    try {
      await authRequest('verify-email', { token }, user.id)
      if (inFlight.current) {
        setVerified(true)
        clearLink()
      }
      await verificationChanged()
    } catch (failure) {
      if (!inFlight.current) return
      if (failure.status === 401 || failure.code === 'ACCOUNT_CHANGED') await refresh()
      else if (failure.status === 400) {
        setError('This verification link is invalid or expired. Sign in with the account that received it, or request a new email.')
      } else if (failure.status === 503) {
        setError('Email verification is currently unavailable. Please try again later.')
      } else {
        setError('Unable to verify your email. Please try again.')
      }
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  async function handleSwitch() {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError('')
    try { await logout() }
    catch { setError('Unable to sign out. Please try again.') }
    finally {
      inFlight.current = false
      setPending(false)
    }
  }

  if (!verified && token && !loading && !sessionError && !user) {
    return <Navigate to="/login" replace state={{ verification: link.id }} />
  }

  return (
    <div className="flex min-h-[calc(100vh-80px)] items-center justify-center px-4 py-10">
      <section className="w-full max-w-[545px] space-y-5 rounded-xl bg-white p-6 shadow-sm sm:p-9">
        <h1 className="text-3xl font-bold">Verify your email</h1>
        {verified ? (
          <p role="status">Email verified. You can now search for courses, manage your watchlist, and receive notifications for watches with Notify turned on.</p>
        ) : !token ? (
          <p role="alert">{link ? 'This verification link is malformed.' : 'This verification link is missing its token.'} Open the full link from your email, or request a new email.</p>
        ) : loading ? (
          <p role="status">Checking session…</p>
        ) : sessionError ? (
          <>
            <p role="alert">{sessionError}</p>
            <button type="button" onClick={refresh} className={textButton}>Retry</button>
          </>
        ) : (
          <form onSubmit={handleVerify} className="space-y-4">
            <p className="break-words">Signed in as <strong>{user.email}</strong>. Use the account that received the verification email.</p>
            {error && <p role="alert" className="text-red-600">{error}</p>}
            <div className="flex flex-wrap items-center gap-4">
              <button type="submit" disabled={pending} className={primaryButton}>Verify email</button>
              <button type="button" disabled={pending} onClick={handleSwitch} className={`${textButton} disabled:opacity-60`}>Use a different account</button>
            </div>
          </form>
        )}
        <Link to={returnPath} className={`inline-block ${textButton}`}>{returnLabel}</Link>
      </section>
    </div>
  )
}
