import { useState, type FormEvent } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { signIn } from './session'
import { SESSION_QUERY_KEY, useSession } from './session-query'

export default function LoginPage() {
  const session = useSession()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const target = (location.state as { from?: string } | null)?.from ?? '/'

  if (session.isSuccess && (session.data.user !== null || !session.data.authRequired)) {
    return <Navigate to={target} replace />
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      await signIn(username, password)
      await queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY })
      navigate(target, { replace: true })
    } catch (signInError) {
      setError(signInError instanceof Error ? signInError.message : 'Sign-in failed')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="session-page">
      <section className="session-card" aria-labelledby="sign-in-title">
        <span className="eyebrow">Algo trading / Controller</span>
        <h1 id="sign-in-title">Sign in</h1>
        <p className="session-card__lede">
          The dashboard can start and stop exchange strategies, so access requires an account.
        </p>
        <form className="session-form" onSubmit={(event) => void submit(event)}>
          <label htmlFor="username">Username</label>
          <input
            id="username"
            name="username"
            autoComplete="username"
            autoFocus
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
          />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          {error && <p role="alert" className="error session-form__error">{error}</p>}
          <button type="submit" className="session-form__submit" disabled={submitting}>
            {submitting ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  )
}
