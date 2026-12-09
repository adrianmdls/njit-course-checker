import { AuthProvider, RequireAuth, SessionHome, verificationRequiredPath } from './auth'
import { BrowserRouter, Routes, Route } from 'react-router'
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
            <Route element={<VerificationFlow />}>
              <Route path="/" element={<SessionHome />} />
              <Route path="/login" element={<Login />} />
              <Route path="/verify-email" element={<VerifyEmail />} />
              <Route path="/register" element={<Register />} />
              <Route element={<RequireAuth verificationPage />}>
                <Route path={verificationRequiredPath} element={<VerificationRequired />} />
                <Route path="/delete-account" element={<Account deletionOnly />} />
              </Route>
              <Route element={<RequireAuth />}>
                <Route path="/dashboard" element={<Dashboard />} />
                <Route path="/account" element={<Account />} />
              </Route>
              <Route path="*" element={<SessionHome />} />
            </Route>
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  )
}
