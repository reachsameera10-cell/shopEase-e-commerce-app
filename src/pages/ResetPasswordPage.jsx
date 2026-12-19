import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { FiArrowUpRight, FiEye, FiEyeOff, FiLock } from 'react-icons/fi'
import SiteFooter from '../components/SiteFooter.jsx'
import SiteHeader from '../components/SiteHeader.jsx'
import { getApiErrorMessage, resetPassword } from '../services/api.js'

function getPasswordRequirements(password) {
  const missing = []

  if (password.length < 8) missing.push('at least 8 characters')
  if (!/[a-z]/.test(password)) missing.push('one lowercase letter')
  if (!/[A-Z]/.test(password)) missing.push('one uppercase letter')
  if (!/[0-9]/.test(password)) missing.push('one number')
  if (!/[^A-Za-z0-9]/.test(password)) missing.push('one special character')

  const exceedsByteLimit = new TextEncoder().encode(password).length > 72
  const meetsRequirements = missing.length === 0 && !exceedsByteLimit

  if (meetsRequirements) {
    return { meetsRequirements, message: 'Password meets all requirements.' }
  }

  const missingMessage = missing.length
    ? `Missing: ${missing.length === 1
      ? missing[0]
      : `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}`}.`
    : ''
  const byteLimitMessage = exceedsByteLimit ? 'Password exceeds the 72 UTF-8 byte limit.' : ''

  return {
    meetsRequirements,
    message: [missingMessage, byteLimitMessage].filter(Boolean).join(' '),
  }
}

function ResetPasswordPage({ onSearch }) {
  const [token] = useState(() => {
    const fragment = new URLSearchParams(window.location.hash.slice(1))
    return fragment.get('token') || ''
  })
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [newPasswordVisible, setNewPasswordVisible] = useState(false)
  const [confirmPasswordVisible, setConfirmPasswordVisible] = useState(false)
  const isValidResetToken = /^[A-Za-z0-9_-]{43}$/.test(token)
  const passwordRequirements = getPasswordRequirements(newPassword)

  useEffect(() => {
    if (window.location.hash.includes('token=')) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
    }
  }, [])

  async function submit(event) {
    event.preventDefault()
    const formData = new FormData(event.currentTarget)
    const newPassword = formData.get('newPassword')
    const confirmPassword = formData.get('confirmPassword')
    setError('')

    if (newPassword !== confirmPassword) {
      setError('The passwords do not match.')
      return
    }

    setSubmitting(true)
    try {
      await resetPassword({ token, newPassword })
      setSuccess(true)
    } catch (requestError) {
      setError(getApiErrorMessage(requestError))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="app-shell">
      <SiteHeader onSearch={onSearch} />
      <main className="account-page page-container">
        <section className="account-panel" aria-labelledby="reset-password-heading">
          <div className="account-icon"><FiLock aria-hidden="true" /></div>
          <p className="eyebrow">Secure your account</p>
          <h1 id="reset-password-heading">Choose a new password.</h1>
          {success ? (
            <>
              <p className="account-intro" role="status">Your password has been reset. You can now sign in.</p>
              <Link className="button button-dark account-submit account-back-link" to="/account">
                Sign in <FiArrowUpRight aria-hidden="true" />
              </Link>
            </>
          ) : !isValidResetToken ? (
            <>
              <p className="account-intro" role="alert">This password reset link is invalid or has expired.</p>
              <Link className="button button-dark account-submit account-back-link" to="/forgot-password">
                Request a new link <FiArrowUpRight aria-hidden="true" />
              </Link>
            </>
          ) : (
            <>
              <p className="account-intro">
                Choose a new password to secure your account.
              </p>
              <form className="account-form" onSubmit={submit}>
                <label className="account-password-label">
                  New password
                  <span className="account-password-input">
                    <input
                      autoComplete="new-password"
                      minLength={8}
                      name="newPassword"
                      onChange={(event) => setNewPassword(event.target.value)}
                      required
                      type={newPasswordVisible ? 'text' : 'password'}
                      value={newPassword}
                    />
                    <button
                      aria-label={newPasswordVisible ? 'Hide new password' : 'Show new password'}
                      aria-pressed={newPasswordVisible}
                      className="account-password-toggle"
                      onClick={() => setNewPasswordVisible((visible) => !visible)}
                      type="button"
                    >
                      {newPasswordVisible ? <FiEyeOff aria-hidden="true" /> : <FiEye aria-hidden="true" />}
                    </button>
                  </span>
                </label>
                <p
                  aria-live="polite"
                  className={`password-requirements${passwordRequirements.meetsRequirements ? ' is-valid' : ''}`}
                  role="status"
                >
                  {passwordRequirements.message}
                </p>
                <label className="account-password-label">
                  Confirm new password
                  <span className="account-password-input">
                    <input
                      autoComplete="new-password"
                      minLength={8}
                      name="confirmPassword"
                      onChange={(event) => setConfirmPassword(event.target.value)}
                      required
                      type={confirmPasswordVisible ? 'text' : 'password'}
                      value={confirmPassword}
                    />
                    <button
                      aria-label={confirmPasswordVisible ? 'Hide confirmed password' : 'Show confirmed password'}
                      aria-pressed={confirmPasswordVisible}
                      className="account-password-toggle"
                      onClick={() => setConfirmPasswordVisible((visible) => !visible)}
                      type="button"
                    >
                      {confirmPasswordVisible ? <FiEyeOff aria-hidden="true" /> : <FiEye aria-hidden="true" />}
                    </button>
                  </span>
                </label>
                {error && <p className="form-error" role="alert">{error}</p>}
                <button
                  className="button button-dark account-submit"
                  disabled={
                    submitting
                    || !isValidResetToken
                    || !passwordRequirements.meetsRequirements
                    || newPassword !== confirmPassword
                  }
                  type="submit"
                >
                  {submitting ? 'Updating…' : 'Reset password'}
                  {!submitting && <FiArrowUpRight aria-hidden="true" />}
                </button>
              </form>
              <p className="account-switch">
                <Link to="/account">Back to sign in</Link>
              </p>
            </>
          )}
        </section>
      </main>
      <SiteFooter />
    </div>
  )
}

export default ResetPasswordPage
