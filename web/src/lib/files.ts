import type { MessageKey } from '../i18n'
import type { icons } from '../ui/icons.gen'
import type { Node } from './api'

export type Kind = 'folder' | 'image' | 'video' | 'audio' | 'pdf' | 'document' | 'sheet' | 'slides' | 'archive' | 'code' | 'text' | 'file'

export function kindOf(n: Pick<Node, 'is_dir' | 'mime'>): Kind {
  const m = n.mime
  if (n.is_dir) return 'folder'
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  if (m === 'application/pdf') return 'pdf'
  if (/spreadsheet|ms-excel|csv|tab-separated/.test(m)) return 'sheet'
  if (/presentation|powerpoint/.test(m)) return 'slides'
  if (/msword|wordprocessing|opendocument\.text/.test(m)) return 'document'
  if (/zip|compressed|rar|x-tar|x-xz/.test(m)) return 'archive'
  if (/^text\/(x-|html|css|javascript)|json|xml|yaml|toml/.test(m)) return 'code'
  if (m.startsWith('text/')) return 'text'
  return 'file'
}

export const kindIcon: Record<Kind, keyof typeof icons> = {
  folder: 'folder-fill', image: 'image-fill', video: 'movie-fill', audio: 'music_note-fill', pdf: 'picture_as_pdf-fill', document: 'description-fill',
  sheet: 'table_chart-fill', slides: 'slideshow-fill', archive: 'folder_zip-fill', code: 'code', text: 'article-fill', file: 'draft-fill',
}

export const kindLabel = (n: Node) => `files.kind.${kindOf(n)}` as MessageKey & `files.kind.${Kind}`

/** Kinds that open as text. CSV is a "sheet" by icon but still plain text. */
export const isText = (n: Node) => ['code', 'text'].includes(kindOf(n)) || /^text\//.test(n.mime)
