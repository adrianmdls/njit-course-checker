import { Link, useNavigate, useLocation, useOutletContext } from 'react-router'
import { useAuth } from '../auth'
import { authDestination } from '../authNavigation'

import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'

export default function Login() {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)

  const { login } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const { link, linkProblem, returnTo } = useOutletContext()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  async function handleSubmit(event) {
    event.preventDefault()
    setError('')
    setPending(true)
    try {
      const user = await login(username, password)
      if (!user) return
      if (link?.token) {
        navigate('/verify-email', { replace: true, state: { verification: link.id, returnTo } })
      } else {
        navigate(authDestination(user, returnTo), {
          replace: true, state: user.email_verification_required ? { returnTo } : undefined,
        })
      }
    } catch (failure) { setError(failure.message) }
    finally { setPending(false) }
  }

  return (
    <div className="auth-layout">
      <div className="auth-card max-w-[545px]">
        <h1 className="mb-5 text-center text-3xl font-bold sm:mb-8 sm:text-4xl">
          Login
        </h1>

        {location.state?.registered && (
          <p role="status" className={`feedback mb-4 ${location.state.emailDeliveryDelayed && location.state.verificationEmailQueued ? 'feedback-warning' : 'feedback-success'}`}>
            Account created. Please log in.
            {location.state.verificationEmailQueued && (location.state.emailDeliveryDelayed
              ? ' Your verification email was queued. Delivery may be delayed. If your link expires, log in to request a new verification email.'
              : ' Check your inbox for a link to verify your email address.')}
          </p>
        )}
        {location.state?.passwordChanged && (
          <p role="status" className="feedback feedback-success mb-4">Password changed. Sign in with your new password.</p>
        )}
        {link?.token && <p className="feedback mb-4">Log in with the account that received the verification email.</p>}
        {linkProblem === 'expired' && <p role="status" className="feedback feedback-warning mb-4">Your verification session expired. Reopen the latest email or log in to request a new link.</p>}
        <form onSubmit={handleSubmit} className="space-y-4 sm:space-y-6">
          <div>
            <label
              htmlFor="username"
              className="mb-2 block font-semibold text-[#0B1733]"
            >
              Username / Email
            </label>
            <input
              id="username"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              required
              className="field"
            />
          </div>

          <div>
            <label
              htmlFor="password"
              className="mb-2 block font-semibold text-[#0B1733]"
            >
              Password
            </label>

            <div className="relative">
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                className="field pr-14"
              />

              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="action action-icon absolute inset-y-0.5 right-0.5 py-0"
              >
                {showPassword ? <EyeOff size={22} aria-hidden="true" /> : <Eye size={22} aria-hidden="true" />}
              </button>
            </div>
          </div>

          {error && <p role="alert" className="feedback feedback-error">{error}</p>}
          <button
            disabled={pending}
            aria-busy={pending}
            type="submit"
            className="action action-primary w-full"
          >
            {pending ? 'Logging in…' : 'Login'}
          </button>
        </form>
        <p className="mt-5 text-center text-sm text-slate-600">
          Don't have an account?{' '}
          <Link to="/register" className="action action-inline">
            Register
          </Link>
        </p>
      </div>
    </div>
  )
}
