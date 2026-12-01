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
    <div className="flex min-h-[calc(100vh-80px)] items-center justify-center px-4 py-10">
      <div className="w-full max-w-[640px] rounded-xl bg-white px-9 py-9 shadow-sm">
        <h1 className="mb-7 text-center text-4xl font-bold text-[#0B1733]">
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
              className="w-full rounded-md border border-slate-300 px-4 py-3 outline-none focus:border-red-600 focus:ring-2 focus:ring-red-100"
            />
            <p id="register-username-help" className="mt-1 text-xs text-slate-500">
              3–50 characters; letters, numbers, and underscores only.
            </p>
            {fieldErrors.username && <p id="register-username-error" role="alert" className="mt-1 text-sm text-red-600">{fieldErrors.username}</p>}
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
              className="w-full rounded-md border border-slate-300 px-4 py-3 outline-none focus:border-red-600 focus:ring-2 focus:ring-red-100"
            />
            {fieldErrors.email && <p id="register-email-error" role="alert" className="mt-1 text-sm text-red-600">{fieldErrors.email}</p>}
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
                className="w-full rounded-md border border-slate-300 px-4 py-3 pr-12 outline-none focus:border-red-600 focus:ring-2 focus:ring-red-100"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute inset-y-0 right-4 flex cursor-pointer items-center text-slate-400 hover:text-slate-600"
              >
                {showPassword ? <EyeOff size={22} /> : <Eye size={22} />}
              </button>
            </div>
            <p id="register-password-help" className="mt-1 text-xs text-slate-500">
              15–128 characters.
            </p>
            {fieldErrors.password && <p id="register-password-error" role="alert" className="mt-1 text-sm text-red-600">{fieldErrors.password}</p>}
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
                className="w-full rounded-md border border-slate-300 px-4 py-3 pr-12 outline-none focus:border-red-600 focus:ring-2 focus:ring-red-100"
              />
              <button
                type="button"
                onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                aria-label={showConfirmPassword ? 'Hide password' : 'Show password'}
                className="absolute inset-y-0 right-4 flex cursor-pointer items-center text-slate-400 hover:text-slate-600"
              >
                {showConfirmPassword ? <EyeOff size={22} /> : <Eye size={22} />}
              </button>
            </div>
            {fieldErrors.confirmPassword && <p id="register-confirm-error" role="alert" className="mt-1 text-sm text-red-600">{fieldErrors.confirmPassword}</p>}
          </div>

          {error && (
            <p role="alert" className="text-sm text-red-600">
              {error}
            </p>
          )}

          <button
            disabled={pending}
            type="submit"
            className="w-full cursor-pointer rounded-md bg-[#D60000] px-4 py-3 font-semibold text-white transition-colors hover:bg-red-700"
          >
            Register
          </button>
          <p className="text-center text-sm text-slate-600">
            Already have an account?{' '}
            <Link to="/login" className="font-semibold text-[#0B1733] transition-colors hover:text-red-700 hover:underline">
              Log in
            </Link>
          </p>
        </form>
      </div>
    </div>
  )
}
