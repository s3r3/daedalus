/**
 * Test fetch setup for daemon auth (Fase 1.1, 2026-12-31).
 *
 * The server now requires the daemon token on every API endpoint. The real
 * Web UI handles this by fetching `GET /auth/bootstrap` once and attaching
 * `Authorization: Bearer <token>` (retrying once after a 401 when the daemon
 * restarted and rotated the token). This setup mirrors that exact client
 * behaviour for the integration tests, so the ~270 existing fetch call sites
 * keep testing route behaviour instead of token plumbing.
 *
 * It does NOT weaken assertions: a request that should fail for route reasons
 * still fails the same way, and the dedicated auth regression tests
 * (tests/daemon-auth.test.ts) bypass this wrapper with raw node:http
 * requests to prove unauthenticated requests are rejected with 401.
 */

const originalFetch = globalThis.fetch
const tokenByOrigin = new Map<string, string>()

async function bootstrapToken(origin: string): Promise<string | undefined> {
  const cached = tokenByOrigin.get(origin)
  if (cached) return cached
  try {
    const res = await originalFetch(new URL('/auth/bootstrap', origin))
    if (!res.ok) return undefined
    const body = (await res.json()) as { token?: unknown }
    if (typeof body.token === 'string' && body.token) {
      tokenByOrigin.set(origin, body.token)
      return body.token
    }
  } catch {
    /* server not up yet — caller sees the original 401 */
  }
  return undefined
}

function urlOf(input: Parameters<typeof fetch>[0]): URL | undefined {
  try {
    if (typeof input === 'string') return new URL(input)
    if (input instanceof URL) return input
    return new URL(input.url)
  } catch {
    return undefined
  }
}

globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
  const response = await originalFetch(input, init)
  if (response.status !== 401) return response
  const url = urlOf(input)
  if (!url || (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]')) return response
  if (url.pathname === '/auth/bootstrap') return response
  // Token rotated (new server instance on a reused port) or never fetched:
  // drop any cached token, bootstrap a fresh one, retry exactly once.
  tokenByOrigin.delete(url.origin)
  const token = await bootstrapToken(url.origin)
  if (!token) return response
  const headers = new Headers(init?.headers)
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`)
  return originalFetch(input, { ...init, headers })
}
