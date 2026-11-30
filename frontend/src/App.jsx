import { AuthProvider, RequireAuth, verificationRequiredPath } from './auth'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router'
import MainLayout from './layouts/MainLayout'
import VerificationFlow from './layouts/VerificationFlow'
import Login from './pages/Login'
import Register from './pages/Register'
import VerifyEmail from './pages/VerifyEmail'
import VerificationRequired from './pages/VerificationRequired'
import Dashboard from './pages/Dashboard'
import Account from './pages/Account'

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route element={<MainLayout />}>
            <Route path="/" element={<Navigate to="/login" replace />} />
            <Route element={<VerificationFlow />}>
              <Route path="/login" element={<Login />} />
              <Route path="/verify-email" element={<VerifyEmail />} />
            </Route>
            <Route path="/register" element={<Register />} />
            <Route element={<RequireAuth verificationPage />}>
              <Route path={verificationRequiredPath} element={<VerificationRequired />} />
            </Route>
            <Route element={<RequireAuth />}>
              <Route path="/dashboard" element={<Dashboard />} />
              <Route path="/account" element={<Account />} />
            </Route>
            <Route path="*" element={<Navigate to="/login" replace />} />
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  )
}
