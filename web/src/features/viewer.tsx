import { useQuery } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '../i18n'
import { ApiError, startDownload, type Node, type Source } from '../lib/api'
import { isText, kindOf } from '../lib/files'
import { Button, IconButton, Loading, spring } from '../ui/core'
import { useModal } from '../ui/overlay'
import { FileIcon, isSecondClick } from './items'

const TEXT_LIMIT = 512 * 1024

function TextView({ url, size }: { url: string; size: number }) {
  const { t, fmt } = useI18n()
  const q = useQuery({
    queryKey: ['text', url, size],
    queryFn: async ({ signal }) => {
      const r = await fetch(url, { headers: { Range: `bytes=0-${TEXT_LIMIT - 1}` }, signal })
      if (!r.ok && r.status !== 416) throw new ApiError('unknown') // 416: empty file
      const buf = r.status === 416 ? new ArrayBuffer(0) : await r.arrayBuffer()
      // Older Japanese and Chinese files are often not UTF-8.
      for (const enc of ['utf-8', 'shift_jis', 'gb18030']) {
        try {
          return new TextDecoder(enc, { fatal: true }).decode(size > TEXT_LIMIT ? buf.slice(0, cut(new Uint8Array(buf))) : buf)
        } catch { /* try the next encoding */ }
      }
      return new TextDecoder().decode(buf)
    },
  })
  if (q.isPending) return <Loading />
  if (q.error) return <p>{t('viewer.failed')}</p>
  return (
    <div className="text-view">
      {size > TEXT_LIMIT && <p className="muted">{t('viewer.truncated', { size: fmt.bytes(TEXT_LIMIT) })}</p>}
      <pre translate="no">{q.data}</pre>
    </div>
  )
}

/** Ends a truncated buffer at a line break so no character is split. */
function cut(b: Uint8Array) {
  const i = b.lastIndexOf(10)
  return i > 0 ? i : b.length
}

function Content({ node, source }: { node: Node; source: Source }) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const [ready, setReady] = useState(false)
  const url = source.content(node.id)
  const kind = kindOf(node)
  const fail = () => setFailed(true)
  if (!failed) {
    if (kind === 'image' && node.mime !== 'image/svg+xml')
      return <>{!ready && <Loading />}<img src={url} alt={node.name} className={ready ? 'ready' : 'pending'} onLoad={() => setReady(true)} onError={fail} /></>
    if (kind === 'video') return <video src={url} controls autoPlay playsInline onError={fail} />
    if (kind === 'audio') return <div className="audio-view"><FileIcon node={node} size={96} /><audio src={url} controls autoPlay onError={fail} /></div>
    if (kind === 'pdf') return <iframe src={url} title={node.name} />
    if (isText(node)) return <TextView url={url} size={node.size} />
  }
  return (
    <div className="no-preview">
      <FileIcon node={node} size={96} />
      <p>{failed ? t('viewer.failed') : t('viewer.noPreview')}</p>
      <Button variant="filled" icon="download" onClick={() => startDownload(source.content(node.id, true))}>{t('files.download')}</Button>
    </div>
  )
}

function Body({ nodes, node, source, onGo, onClose }: ViewerProps & { node: Node }) {
  const { t, fmt } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  useModal(ref, onClose)
  const [dir, setDir] = useState(0)
  const i = nodes.findIndex((n) => n.id === node.id)
  const go = (d: number) => {
    const n = nodes[i + d]
    if (n) [setDir(d), onGo(n)]
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as Element).matches?.('video, audio, input')) return
      if (e.key === 'ArrowLeft') go(-1)
      if (e.key === 'ArrowRight') go(1)
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  })
  // Container transform: grow out of the item that was opened.
  const [from] = useState(() => {
    const r = document.querySelector(`[data-id="${CSS.escape(node.id)}"]`)?.getBoundingClientRect()
    if (!r) return { opacity: 0, scale: 0.9 }
    return { opacity: 0.4, x: r.left + r.width / 2 - innerWidth / 2, y: r.top + r.height / 2 - innerHeight / 2, scaleX: r.width / innerWidth, scaleY: r.height / innerHeight, borderRadius: 120 }
  })
  return (
    <motion.div ref={ref} data-modal role="dialog" aria-modal aria-label={node.name} tabIndex={-1} className="viewer"
      initial={from} animate={{ opacity: 1, x: 0, y: 0, scale: 1, scaleX: 1, scaleY: 1, borderRadius: 0 }} exit={{ opacity: 0, scale: 0.92, borderRadius: 40, transition: { duration: 0.2 } }}
      transition={{ type: 'spring', duration: 0.5, bounce: 0.12 }}>
      <header>
        <IconButton icon="arrow_back" label={t('common.back')} onClick={onClose} data-autofocus />
        <FileIcon node={node} />
        <div className="viewer-title"><b translate="no">{node.name}</b><small>{fmt.bytes(node.size)}</small></div>
        <IconButton icon="download" label={t('files.download')} onClick={() => startDownload(source.content(node.id, true))} />
      </header>
      <div className="viewer-stage" onClick={(e) => !isSecondClick(e) && (e.target as Element).classList.contains('viewer-page') && onClose()}>
        <AnimatePresence initial={false} mode="popLayout" custom={dir}>
          <motion.div key={node.id} className="viewer-page" custom={dir}
            variants={{ in: (d: number) => ({ x: d * 120, opacity: 0 }), on: { x: 0, opacity: 1 }, out: (d: number) => ({ x: d * -120, opacity: 0 }) }}
            initial="in" animate="on" exit="out" transition={spring}>
            <Content node={node} source={source} />
          </motion.div>
        </AnimatePresence>
        {i > 0 && <IconButton className="prev" icon="chevron_right" label={t('viewer.previous')} onClick={() => go(-1)} />}
        {i >= 0 && i < nodes.length - 1 && <IconButton className="next" icon="chevron_right" label={t('viewer.next')} onClick={() => go(1)} />}
      </div>
    </motion.div>
  )
}

export interface ViewerProps { nodes: Node[]; source: Source; onGo(n: Node): void; onClose(): void }

export function Viewer({ node, ...rest }: ViewerProps & { node?: Node }) {
  return createPortal(<AnimatePresence>{node && <Body key="v" node={node} {...rest} />}</AnimatePresence>, document.body)
}
