import { Link, useNavigate } from 'react-router'
import { authRequest } from '../auth'

import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'

export default function Register() {
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [error, setError] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})

  const navigate = useNavigate()
  const [pending, setPending] = useState(false)

  async function handleSubmit(event) {
    event.preventDefault()
    setError('')
    setFieldErrors({})

    if (password !== confirmPassword) {
      setFieldErrors({ confirmPassword: 'Passwords do not match.' })
      return
    }

    setPending(true)
    try {
      const result = await authRequest('register', { username, email, password })
      navigate('/login', {
        state: {
          registered: true, verificationEmailQueued: result.verification_email_queued === true,
          emailDeliveryDelayed: result.email_delivery_delayed === true,
        },
        replace: true,
      })
    } catch (failure) {
      if (failure.fields) setFieldErrors(failure.fields)
      else setError(failure.message)
    }
    finally { setPending(false) }
  }

  return (
    <div className="auth-layout">
      <div className="auth-card max-w-[545px]">
        <h1 className="mb-5 text-center text-3xl font-bold sm:mb-7 sm:text-4xl">
          Register
        </h1>

        <form onSubmit={handleSubmit} noValidate className="space-y-5">
          <div>
            <label htmlFor="register-username" className="mb-2 block font-semibold text-[#0B1733]">
              Username
            </label>
            <input
              id="register-username"
              aria-describedby={fieldErrors.username ? 'register-username-help register-username-error' : 'register-username-help'}
              aria-invalid={Boolean(fieldErrors.username)}
              type="text"
              autoComplete="username"
              placeholder="Enter your username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              required
              className="field"
            />
            <p id="register-username-help" className="mt-1 text-xs text-slate-600">
              3–50 characters; letters, numbers, and underscores only.
            </p>
            {fieldErrors.username && <p id="register-username-error" role="alert" className="mt-1 field-error">{fieldErrors.username}</p>}
          </div>

          <div>
            <label htmlFor="register-email" className="mb-2 block font-semibold text-[#0B1733]">
              Email
            </label>
            <input
              id="register-email"
              aria-describedby={fieldErrors.email ? 'register-email-error' : undefined}
              aria-invalid={Boolean(fieldErrors.email)}
              type="email"
              autoComplete="email"
              placeholder="Enter your email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              className="field"
            />
            {fieldErrors.email && <p id="register-email-error" role="alert" className="mt-1 field-error">{fieldErrors.email}</p>}
          </div>

          <div>
            <label htmlFor="register-password" className="mb-2 block font-semibold text-[#0B1733]">
              Password
            </label>
            <div className="relative">
              <input
                id="register-password"
                aria-describedby={fieldErrors.password ? 'register-password-help register-password-error' : 'register-password-help'}
                aria-invalid={Boolean(fieldErrors.password)}
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Enter your password"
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
            <p id="register-password-help" className="mt-1 text-xs text-slate-600">
              15–128 characters.
            </p>
            {fieldErrors.password && <p id="register-password-error" role="alert" className="mt-1 field-error">{fieldErrors.password}</p>}
          </div>

          <div>
            <label htmlFor="register-confirm" className="mb-2 block font-semibold text-[#0B1733]">
              Confirm Password
            </label>
            <div className="relative">
              <input
                id="register-confirm"
                aria-describedby={fieldErrors.confirmPassword ? 'register-confirm-error' : undefined}
                aria-invalid={Boolean(fieldErrors.confirmPassword)}
                type={showConfirmPassword ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Confirm your password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
                className="field pr-14"
              />
              <button
                type="button"
                onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                aria-label={showConfirmPassword ? 'Hide password' : 'Show password'}
                className="action action-icon absolute inset-y-0.5 right-0.5 py-0"
              >
                {showConfirmPassword ? <EyeOff size={22} aria-hidden="true" /> : <Eye size={22} aria-hidden="true" />}
              </button>
            </div>
            {fieldErrors.confirmPassword && <p id="register-confirm-error" role="alert" className="mt-1 field-error">{fieldErrors.confirmPassword}</p>}
          </div>

          {error && (
            <p role="alert" className="feedback feedback-error">
              {error}
            </p>
          )}

          <button
            disabled={pending}
            aria-busy={pending}
            type="submit"
            className="action action-primary w-full"
          >
            {pending ? 'Creating account…' : 'Register'}
          </button>
          <p className="text-center text-sm text-slate-600">
            Already have an account?{' '}
            <Link to="/login" className="action action-inline">
              Log in
            </Link>
          </p>
        </form>
      </div>
    </div>
  )
}
