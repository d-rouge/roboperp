export interface SessionUser {
  username: string
}

export interface SessionState {
  authRequired: boolean
  user: SessionUser | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseSession(value: unknown): SessionState | null {
  if (!isRecord(value) || typeof value.authRequired !== 'boolean') return null
  if (value.user === null) return { authRequired: value.authRequired, user: null }
  if (!isRecord(value.user)) return null
  const username = value.user.username
  if (typeof username !== 'string' || username.trim() === '') return null
  return { authRequired: value.authRequired, user: { username } }
}

async function readBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function errorMessage(body: unknown, fallback: string): string {
  if (isRecord(body) && typeof body.message === 'string' && body.message.trim() !== '') {
    return body.message
  }
  return fallback
}

export async function fetchSession(signal?: AbortSignal): Promise<SessionState> {
  const response = await fetch('/api/auth/session', { signal, credentials: 'same-origin' })
  if (!response.ok) throw new Error(`Server responded with HTTP ${response.status}`)
  const session = parseSession(await readBody(response))
  if (!session) throw new Error('Invalid server response')
  return session
}

export async function signIn(username: string, password: string): Promise<SessionUser> {
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ username, password }),
  })
  const body = await readBody(response)
  if (!response.ok) {
    throw new Error(errorMessage(body, `Sign-in failed with HTTP ${response.status}`))
  }
  if (!isRecord(body) || !isRecord(body.user) || typeof body.user.username !== 'string') {
    throw new Error('Invalid server response')
  }
  return { username: body.user.username }
}

export async function signOut(): Promise<void> {
  const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
  if (!response.ok) throw new Error(errorMessage(await readBody(response), `Sign-out failed with HTTP ${response.status}`))
}
