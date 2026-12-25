export type Role = 'admin' | 'member' | 'viewer'

export interface Me { id: number; username: string; display_name: string; role: Role; locale: string }
export interface Person { id: number; username: string; display_name: string; role?: Role }
export interface Node {
  id: string; parent_id: string; name: string; is_dir: boolean; size: number; mime: string; has_thumb: boolean
  created_at: string; updated_at: string; trashed_at?: string; starred: boolean; shared: boolean; owner?: Person
  perm: 'read' | 'write' | 'own'; can_remove: boolean
}
export interface Listing { items: Node[]; path?: Node[] }
export interface Site {
  name: Record<string, string>; announcement: Record<string, string>; default_locale: string; seed_color: string
  allow_registration: boolean; allow_public_links: boolean; max_upload_size: number; trash_retention_days: number
}
export interface Bootstrap { needs_setup: boolean; user: Me | null; site: Site }
export interface PublicLink { id: string; token: string; has_password: boolean; expires_at: string | null; visits: number; created_at: string }
export interface Sharing { owner: Person; shares: { user: Person; role: Role; can_write: boolean; inherited: boolean }[]; links: PublicLink[]; below: SharedBelow[] }
/** A share or a public link set on something inside the folder. */
export interface SharedBelow { node_id: string; node_name: string; user?: Person; link_id?: string }
export interface Settings {
  site_name: Record<string, string>; announcement: Record<string, string>; default_locale: string; seed_color: string
  allow_registration: boolean; registration_role: Role; allow_public_links: boolean; default_quota: number
  max_upload_size: number; trash_retention_days: number; session_days: number
}
export interface AdminUser extends Me {
  disabled: boolean; used: number; quota_bytes: number | null; quota: number; last_login_at: string | null; created_at: string
}

/** Carries the server's error code; I18n.error turns it into text. */
export class ApiError extends Error {
  constructor(readonly code: string, readonly params: Record<string, unknown> = {}, readonly status = 0) {
    super(code)
  }
}

export function toApiError(status: number, body: unknown): ApiError {
  const e = (body as { error?: { code: string; params?: Record<string, unknown> } } | null)?.error
  return new ApiError(e?.code ?? (status === 0 || status >= 502 ? 'network' : 'unknown'), e?.params, status)
}

export async function api<T = void>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, {
      method, signal, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (e) {
    if (signal?.aborted) throw e
    throw new ApiError('network')
  }
  const data = res.status === 204 ? undefined : await res.json().catch(() => null)
  if (!res.ok) throw toApiError(res.status, data)
  return data as T
}

/** Where file contents come from: the signed-in API or a public link. */
export interface Source {
  content(id: string, download?: boolean): string
  thumb(n: Node): string
}

export const privateSource: Source = {
  content: (id, dl) => `/api/nodes/${id}/content${dl ? '?download=1' : ''}`,
  thumb: (n) => `/api/nodes/${n.id}/thumb?v=${Date.parse(n.updated_at)}`,
}

export const publicSource = (token: string): Source => ({
  content: (id, dl) => `/api/public/${token}/nodes/${id}/content${dl ? '?download=1' : ''}`,
  thumb: (n) => `/api/public/${token}/nodes/${n.id}/thumb?v=${Date.parse(n.updated_at)}`,
})

export function startDownload(url: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = ''
  document.body.append(a)
  a.click()
  a.remove()
}
