import { hasNativeHttp, nativeHttpFetch, webdavDirect } from '@/sync/nativeHttp'
import { managedWebdavEndpoint, MANAGED_WEBDAV_URL } from '@/sync/managedWebdav'
import { appPath } from '@/utils/appPath'

export function buildAuthHeader(username: string, password: string): string {
  return 'Basic ' + btoa(`${username}:${password}`)
}

function withProxy(url: string): string {
  const configuredProxy = import.meta.env.VITE_WEBDAV_PROXY_URL ?? ''
  if (new URL(url).origin === new URL(MANAGED_WEBDAV_URL).origin) {
    return managedWebdavEndpoint(url)
  }
  const normalizedProxy = configuredProxy.replace(/\/$/, '')
  const proxyUrl = normalizedProxy && normalizedProxy !== '/api/internal-webdav'
    ? `${normalizedProxy}/api/webdav-proxy/`
    : appPath('api/webdav-proxy/')
  return `${proxyUrl}?url=${encodeURIComponent(url)}`
}

const WEBDAV_TIMEOUT_MS = 15_000

function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'AbortError')), WEBDAV_TIMEOUT_MS)
  return fetch(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer))
}

// Minimal Response-like shape shared by both transports (Response satisfies it).
// headers is optional because the native transport returns a plain object; the
// proxy/direct transports return a real Response with a readable Headers.
interface WebdavResponse {
  status: number
  ok: boolean
  statusText: string
  text: () => Promise<string>
  headers?: { get: (name: string) => string | null }
}

// Marker header the WebDAV proxy stamps on every response. It lets a proxied
// request tell a genuine proxy reply apart from a static host that 404s the
// /api/webdav-proxy/ path or serves an SPA index.html fallback. Keep in sync
// with api/webdav-proxy.js and the dev middleware in vite.config.ts.
const WEBDAV_PROXY_MARKER = 'x-webdav-proxy'
const WEBDAV_PROXY_MARKER_VALUE = 'lastglance'

// Transport-selecting WebDAV request. On native (Capacitor) it calls the target
// URL directly through the native HTTP stack with a standard Authorization
// header — no CORS proxy. When VITE_WEBDAV_DIRECT is enabled it does the same
// from the browser with a plain fetch (the server must permit the cross-origin
// request via CORS). Otherwise, in the browser/PWA, it routes through the CORS
// proxy with the X-WebDAV-Auth header (which the proxy rewrites to Authorization).
async function webdavFetch(
  method: string,
  targetUrl: string,
  authHeader: string,
  opts: { extraHeaders?: Record<string, string>; body?: string } = {},
): Promise<WebdavResponse> {
  const { extraHeaders = {}, body } = opts
  if (hasNativeHttp) {
    const headers: Record<string, string> = { Authorization: authHeader, ...extraHeaders }
    const r = await nativeHttpFetch(method, targetUrl, headers, body ?? null)
    return { status: r.status, ok: r.ok, statusText: r.statusText, text: async () => r.body }
  }
  if (webdavDirect) {
    return fetchWithTimeout(targetUrl, {
      method,
      headers: { Authorization: authHeader, ...extraHeaders },
      ...(body !== undefined ? { body } : {}),
    })
  }
  return fetchWithTimeout(withProxy(targetUrl), {
    method,
    headers: { 'X-WebDAV-Auth': authHeader, ...extraHeaders },
    ...(body !== undefined ? { body } : {}),
  })
}

function buildFolderUrl(baseUrl: string, folderPath: string): string {
  const base = baseUrl.replace(/\/$/, '')
  const folder = folderPath.replace(/^\//, '').replace(/\/$/, '')
  return `${base}/${folder}`
}

const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><allprop/></propfind>'

// Folders we've already confirmed exist, remembered across page reloads so a
// reload (or a subsequent intent delivery) doesn't re-probe or re-issue MKCOL.
// Keyed by resolved base URL + folder path. Persisting this is what stops the
// backend from firing MKCOL on every load and getting a 405 back (issue #201).
const ENSURED_FOLDER_PREFIX = 'lastglance-webdav-ensured:'

function ensuredKey(base: string, folderPath: string): string {
  return `${ENSURED_FOLDER_PREFIX}${base}\u0000${folderPath}`
}

function isEnsured(key: string): boolean {
  try {
    return globalThis.localStorage?.getItem(key) === '1'
  } catch {
    return false
  }
}

function rememberEnsured(key: string): void {
  try {
    globalThis.localStorage?.setItem(key, '1')
  } catch {
    // No storage available (private mode / native context): harmless, we just
    // re-probe next time rather than caching.
  }
}

// Clears the persisted "folder exists" cache. Called when sync settings change
// so a new/moved folder gets (re)created on the next write.
export function forgetEnsuredFolders(): void {
  try {
    const ls = globalThis.localStorage
    if (!ls) return
    const stale: string[] = []
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i)
      if (k?.startsWith(ENSURED_FOLDER_PREFIX)) stale.push(k)
    }
    for (const k of stale) ls.removeItem(k)
  } catch {
    // ignore
  }
}

// Probes whether a collection already exists. Returns true/false when the server
// answers definitively, or null when we couldn't tell (network/other error) and
// the caller should fall back to attempting MKCOL.
async function folderExists(url: string, authHeader: string): Promise<boolean | null> {
  try {
    const res = await webdavFetch('PROPFIND', url, authHeader, {
      extraHeaders: { Depth: '0', 'Content-Type': 'application/xml' },
      body: PROPFIND_BODY,
    })
    if (res.status === 404) return false
    if (res.ok || res.status === 207) return true
    return null
  } catch {
    return null
  }
}

export async function ensureFolder(baseUrl: string, folderPath: string, authHeader: string): Promise<void> {
  const base = baseUrl.replace(/\/$/, '')
  const normalizedFolder = folderPath.replace(/^\//, '').replace(/\/$/, '')
  const key = ensuredKey(base, normalizedFolder)
  if (isEnsured(key)) return

  // Probe first: if the folder is already there, don't issue MKCOL at all — an
  // MKCOL against an existing collection is what makes servers answer 405 on
  // every reload (issue #201).
  const exists = await folderExists(`${base}/${normalizedFolder}/`, authHeader)
  if (exists === true) {
    rememberEnsured(key)
    return
  }

  // Folder is missing (or the probe was inconclusive). Create each path segment
  // in turn — parents must exist before children, hence the incremental walk.
  const segments = normalizedFolder.split('/')
  let current = ''
  let targetReady = false
  for (let i = 0; i < segments.length; i++) {
    current = current ? `${current}/${segments[i]}` : segments[i]
    const url = `${base}/${current}/`
    const isTarget = i === segments.length - 1
    try {
      const res = await webdavFetch('MKCOL', url, authHeader)
      // 201 Created is success; 405 means the collection already exists, which is
      // expected for parent segments. Anything else (401/403/507, read-only
      // shares, missing parents) is a real problem worth surfacing.
      const alreadyExists = res.status === 405
      if (!res.ok && !alreadyExists) {
        console.warn(`WebDAV: MKCOL ${url} failed: ${res.status} ${res.statusText}`)
      }
      if (isTarget && (res.ok || alreadyExists)) targetReady = true
    } catch (err) {
      console.warn(`WebDAV: MKCOL ${url} failed:`, err)
    }
  }

  // Only cache once the target folder is confirmed present, so a failed creation
  // (e.g. a read-only share) is retried on the next call rather than masked.
  if (targetReady) rememberEnsured(key)
}

export async function putFile(baseUrl: string, folderPath: string, filename: string, content: string, authHeader: string): Promise<void> {
  const folderUrl = buildFolderUrl(baseUrl, folderPath)
  const url = `${folderUrl}/${filename}`
  const res = await webdavFetch('PUT', url, authHeader, {
    extraHeaders: { 'Content-Type': 'application/json' },
    body: content,
  })
  if (!res.ok) {
    throw new Error(`PUT ${filename} failed: ${res.status} ${res.statusText}`)
  }
}


const HREF_RE = /<[^>]*:href[^>]*>([^<]*)<\/[^>]*:href>/gi

export async function listFiles(baseUrl: string, folderPath: string, authHeader: string): Promise<string[]> {
  try {
    return await listFilesStrict(baseUrl, folderPath, authHeader)
  } catch {
    return []
  }
}

// The .json files in a folder: [] when the folder does not exist, and a throw
// for any other failure, where listFiles answers []. For a reader that must
// tell "nothing there" from "could not look" (capabilities.ts).
export async function listFilesStrict(baseUrl: string, folderPath: string, authHeader: string): Promise<string[]> {
  const folderUrl = buildFolderUrl(baseUrl, folderPath) + '/'
  const res = await webdavFetch('PROPFIND', folderUrl, authHeader, {
    extraHeaders: { Depth: '1', 'Content-Type': 'application/xml' },
    body: PROPFIND_BODY,
  })
  if (res.status === 404) return []
  if (!res.ok) throw new Error(`PROPFIND ${folderPath} failed: ${res.status} ${res.statusText}`)
  const text = await res.text()
  const filenames: string[] = []
  let match: RegExpExecArray | null
  HREF_RE.lastIndex = 0
  while ((match = HREF_RE.exec(text)) !== null) {
    const href = decodeURIComponent(match[1].trim())
    const filename = href.split('/').pop() ?? ''
    if (filename.endsWith('.json')) {
      filenames.push(filename)
    }
  }
  return filenames
}

export async function getFile(baseUrl: string, folderPath: string, filename: string, authHeader: string): Promise<string> {
  const folderUrl = buildFolderUrl(baseUrl, folderPath)
  const url = `${folderUrl}/${filename}`
  const res = await webdavFetch('GET', url, authHeader)
  if (!res.ok) {
    throw new Error(`GET ${filename} failed: ${res.status} ${res.statusText}`)
  }
  return res.text()
}

export async function getFileOrNull(baseUrl: string, folderPath: string, filename: string, authHeader: string): Promise<string | null> {
  const folderUrl = buildFolderUrl(baseUrl, folderPath)
  const url = `${folderUrl}/${filename}`
  const res = await webdavFetch('GET', url, authHeader)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`GET ${filename} failed: ${res.status} ${res.statusText}`)
  return res.text()
}

export async function testConnection(baseUrl: string, folderPath: string, username: string, password: string): Promise<{ success: boolean; error?: string }> {
  const authHeader = buildAuthHeader(username, password)
  const folderUrl = buildFolderUrl(baseUrl, folderPath) + '/'
  const usingProxy = !hasNativeHttp && !webdavDirect
  try {
    const res = await webdavFetch('PROPFIND', folderUrl, authHeader, {
      extraHeaders: { Depth: '0', 'Content-Type': 'application/xml' },
      body: PROPFIND_BODY,
    })
    // In proxy mode a reply without the proxy marker never reached the proxy —
    // e.g. a static host 404ing /api/webdav-proxy/, or an SPA index.html
    // fallback returning 200. Either way the WebDAV server was never contacted,
    // so don't report success off a misleading status code.
    if (usingProxy && res.headers?.get(WEBDAV_PROXY_MARKER) !== WEBDAV_PROXY_MARKER_VALUE) {
      return {
        success: false,
        error: 'WebDAV proxy not reachable. The /api/webdav-proxy endpoint did not respond — deploy the proxy sidecar, or set VITE_WEBDAV_DIRECT=true to connect directly.',
      }
    }
    if (res.status === 401) return { success: false, error: 'Authentication failed' }
    if (res.status === 403) return { success: false, error: 'Access denied' }
    if (res.ok || res.status === 207 || res.status === 404) return { success: true }
    return { success: false, error: `Server returned ${res.status} ${res.statusText}` }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { success: false, error: `Network error: ${message}` }
  }
}
