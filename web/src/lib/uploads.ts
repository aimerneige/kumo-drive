import { create } from 'zustand'
import { api, ApiError, toApiError, type Listing, type Node } from './api'
import { notifyError } from './store'

// Files go up in chunks that the server appends, so a dropped connection
// costs at most one chunk and resumes where the server left off.
const CHUNK = 8 * 1024 * 1024
const PARALLEL = 3
const RETRIES = 8

export type UploadState = 'waiting' | 'running' | 'reconnecting' | 'paused' | 'done' | 'error'
export interface Upload {
  id: number; name: string; size: number; sent: number; state: UploadState; mime: string; error?: unknown
}
interface Job { file: File; parent: () => Promise<string>; replace: boolean; serverId?: string; xhr?: XMLHttpRequest }
export interface Incoming { file: File; dirs: string[] }
export type ConflictChoice = 'keep' | 'replace' | 'skip' | 'cancel'

interface State {
  items: Upload[]
  /** Bytes per second, smoothed. */
  speed: number
  conflict: { names: string[]; folder: string; resolve(c: ConflictChoice): void } | null
}
export const useUploads = create<State>(() => ({ items: [], speed: 0, conflict: null }))

const jobs = new Map<number, Job>()
let seq = 0
let onChanged: () => void = () => {}
export const setUploadListener = (fn: () => void) => (onChanged = fn)

const get = (id: number) => useUploads.getState().items.find((i) => i.id === id)
const patch = (id: number, p: Partial<Upload>) =>
  useUploads.setState((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...p } : i)) }))

let mark = { at: 0, bytes: 0 }
function measure(bytes: number) {
  const now = performance.now()
  mark.bytes += bytes
  if (!mark.at) mark.at = now
  const dt = (now - mark.at) / 1000
  if (dt < 0.5) return
  const rate = mark.bytes / dt
  useUploads.setState((s) => ({ speed: s.speed ? s.speed * 0.7 + rate * 0.3 : rate }))
  mark = { at: now, bytes: 0 }
}

let refresh = 0
function changed() {
  clearTimeout(refresh)
  refresh = window.setTimeout(() => onChanged(), 250)
}

function sendChunk(id: number, job: Job, from: number): Promise<{ received: number; node?: Node }> {
  return new Promise((resolve, reject) => {
    const xhr = (job.xhr = new XMLHttpRequest())
    let last = 0
    xhr.open('PATCH', `/api/uploads/${job.serverId}?offset=${from}`)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.responseType = 'json'
    xhr.upload.onprogress = (e) => {
      measure(e.loaded - last)
      last = e.loaded
      patch(id, { sent: from + e.loaded, state: 'running' })
    }
    xhr.onload = () => (xhr.status < 300 && xhr.response ? resolve(xhr.response) : reject(toApiError(xhr.status, xhr.response)))
    xhr.onerror = () => reject(new ApiError('network'))
    xhr.onabort = () => reject(new DOMException('', 'AbortError'))
    xhr.send(job.file.slice(from, from + CHUNK))
  })
}

async function run(id: number) {
  const job = jobs.get(id)!
  let sent = 0
  patch(id, { state: 'running', error: undefined })
  try {
    if (!job.serverId) {
      const parent_id = await job.parent()
      const up = await api<{ id: string; node?: Node }>('POST', '/uploads', { parent_id, name: job.file.name, size: job.file.size, replace: job.replace })
      if (!jobs.has(id)) return void api('DELETE', `/uploads/${up.id}`).catch(() => {}) // cancelled meanwhile
      if (up.node) return finish(id)
      job.serverId = up.id
    } else sent = (await api<{ received: number }>('GET', `/uploads/${job.serverId}`)).received
    let tries = 0
    while (get(id)?.state !== 'paused' && jobs.has(id)) {
      try {
        const r = await sendChunk(id, job, sent)
        if (r.node) return finish(id)
        sent = r.received
        tries = 0
      } catch (e) {
        if (e instanceof ApiError && e.code === 'offset_mismatch') sent = Number(e.params.received)
        else if (e instanceof ApiError && e.code === 'network' && tries < RETRIES) {
          patch(id, { state: 'reconnecting' })
          await new Promise((r) => setTimeout(r, Math.min(15000, 500 * 2 ** tries++)))
          if (!jobs.has(id)) return
          const got = await api<{ received: number }>('GET', `/uploads/${job.serverId}`).catch((e2) => {
            if (e2 instanceof ApiError && e2.code === 'network') return null
            throw e2
          })
          if (got) sent = got.received
        } else throw e
      }
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return // paused or cancelled
    if (error instanceof ApiError && error.code === 'not_found') job.serverId = undefined // expired: start over on retry
    patch(id, { state: 'error', error, sent: 0 })
  } finally {
    pump()
  }
}

function finish(id: number) {
  patch(id, { state: 'done', sent: get(id)?.size ?? 0 })
  jobs.delete(id)
  changed()
}

function pump() {
  const { items } = useUploads.getState()
  let busy = items.filter((i) => i.state === 'running' || i.state === 'reconnecting').length
  if (!busy && !items.some((i) => i.state === 'waiting')) {
    mark = { at: 0, bytes: 0 }
    useUploads.setState({ speed: 0 })
  }
  for (const i of items) {
    if (busy >= PARALLEL) break
    if (i.state !== 'waiting') continue
    busy++
    void run(i.id)
  }
}

export function pauseUpload(id: number) {
  patch(id, { state: 'paused' })
  jobs.get(id)?.xhr?.abort()
}
export function resumeUpload(id: number) {
  patch(id, { state: 'waiting' })
  pump()
}
export function cancelUpload(id: number) {
  const job = jobs.get(id)
  jobs.delete(id)
  job?.xhr?.abort()
  if (job?.serverId) api('DELETE', `/uploads/${job.serverId}`).catch(() => {})
  useUploads.setState((s) => ({ items: s.items.filter((i) => i.id !== id) }))
  pump()
}
export const clearFinished = () =>
  useUploads.setState((s) => {
    for (const i of s.items) if (i.state === 'error') jobs.delete(i.id)
    return { items: s.items.filter((i) => i.state !== 'done' && i.state !== 'error') }
  })
export const isActive = (u: Upload) => !['done', 'error'].includes(u.state)

/** Queues files, asking first about top-level names that already exist. */
export async function enqueue(incoming: Incoming[], parentId: string, folder: string) {
  if (!incoming.length) return
  let replace = false
  try {
    const { items } = await api<Listing>('GET', `/list/folder?id=${parentId}`)
    const taken = new Set(items.filter((n) => !n.is_dir).map((n) => n.name))
    const clash = (i: Incoming) => !i.dirs.length && taken.has(i.file.name.normalize('NFC'))
    const names = incoming.filter(clash).map((i) => i.file.name)
    if (names.length) {
      const choice = await new Promise<ConflictChoice>((resolve) => useUploads.setState({ conflict: { names, folder, resolve } }))
      useUploads.setState({ conflict: null })
      if (choice === 'cancel') return
      if (choice === 'skip') incoming = incoming.filter((i) => !clash(i))
      replace = choice === 'replace'
    }
  } catch (e) {
    return notifyError(e)
  }

  const made = new Map<string, Promise<string>>()
  const ensure = (dirs: string[]): Promise<string> => {
    if (!dirs.length) return Promise.resolve(parentId)
    const key = dirs.join('/')
    let p = made.get(key)
    if (!p) {
      p = ensure(dirs.slice(0, -1)).then(async (parent_id) =>
        (await api<Node>('POST', '/folders', { parent_id, name: dirs[dirs.length - 1], reuse: true })).id)
      p.catch(() => made.delete(key))
      p.then(changed, () => {})
      made.set(key, p)
    }
    return p
  }
  const items = incoming.map(({ file, dirs }): Upload => {
    const id = ++seq
    jobs.set(id, { file, replace, parent: () => ensure(dirs) })
    return { id, name: file.name, size: file.size, sent: 0, state: 'waiting', mime: file.type }
  })
  useUploads.setState((s) => ({ items: [...s.items.filter((i) => i.state !== 'done'), ...items] }))
  pump()
}

export const fromInput = (list: FileList): Incoming[] =>
  [...list].map((file) => ({ file, dirs: file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(0, -1) : [] }))

/** Reads dropped files and whole folders. */
export async function fromDrop(dt: DataTransfer): Promise<Incoming[]> {
  // Entries must be taken before the first await, or the browser drops them.
  const entries = [...dt.items].filter((i) => i.kind === 'file').map((i) => i.webkitGetAsEntry()).filter((e) => !!e)
  const out: Incoming[] = []
  const walk = async (e: FileSystemEntry, dirs: string[]): Promise<void> => {
    if (e.isFile) {
      const file = await new Promise<File>((ok, no) => (e as FileSystemFileEntry).file(ok, no))
      out.push({ file, dirs })
      return
    }
    const reader = (e as FileSystemDirectoryEntry).createReader()
    for (;;) {
      const part = await new Promise<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no)) // at most 100 at a time
      if (!part.length) break
      for (const c of part) await walk(c, [...dirs, e.name])
    }
  }
  for (const e of entries) await walk(e, [])
  return out
}

addEventListener('beforeunload', (e) => {
  if (useUploads.getState().items.some(isActive)) e.preventDefault()
})
