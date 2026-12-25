import { useQuery } from '@tanstack/react-query'
import { motion } from 'motion/react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { useI18n } from '../i18n'
import { api, ApiError, publicSource, startDownload, type Listing, type Node } from '../lib/api'
import { queryClient, useAct, useBoot } from '../lib/session'
import { usePrefs, type SortKey } from '../lib/store'
import { Button, Icon, Loading, Segmented, spring } from '../ui/core'
import { LocaleMenu, Logo, PasswordField, Stage, ThemeButton } from './auth'
import { Empty } from './browser'
import { FileIcon, Items, sortNodes } from './items'
import { Viewer } from './viewer'

const NONE = new Set<string>()

export function PublicPage() {
  const { t, error, localized, fmt, compare } = useI18n()
  const { site } = useBoot()
  const { token = '', id = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const prefs = usePrefs()
  const [pw, setPw] = useState('')
  const source = useMemo(() => publicSource(token), [token])
  const base = `/public/${token}`
  const info = useQuery({ queryKey: ['public', token], queryFn: () => api<{ node: Node; owner_name: string }>('GET', base), staleTime: Infinity })
  const root = info.data?.node
  const list = useQuery({ queryKey: ['public', token, 'list', id], queryFn: () => api<Listing>('GET', `${base}/list?id=${id}`), enabled: !!root?.is_dir })
  const unlock = useAct(() => api('POST', `${base}/unlock`, { password: pw }), { quiet: true, refresh: [], done: () => queryClient.invalidateQueries({ queryKey: ['public', token] }) })
  useEffect(() => { if (root) document.title = root.name }, [root])
  const items = useMemo(() => sortNodes(list.data?.items ?? [], prefs.sort, prefs.desc, compare), [list.data, prefs.sort, prefs.desc, compare])

  if (info.error) {
    if (info.error instanceof ApiError && info.error.code === 'link_password_required')
      return (
        <Stage title={t('share.public.locked')}>
          <form onSubmit={(e) => { e.preventDefault(); unlock.mutate() }}>
            <PasswordField label={t('share.public.password')} value={pw} onChange={(e) => setPw(e.target.value)} error={unlock.error ? error(unlock.error) : undefined} autoFocus autoComplete="off" />
            <Button variant="filled" type="submit" className="big" busy={unlock.isPending} disabled={!pw}>{t('share.public.unlock')}</Button>
          </form>
        </Stage>
      )
    return <Stage title={error(info.error)}><span /></Stage>
  }
  if (!info.data || !root) return <Loading />
  const files = root.is_dir ? items.filter((n) => !n.is_dir) : [root]
  const show = (n: Node | null) => setParams(n ? { preview: n.id } : {}, { replace: !n })
  const open = (n: Node) => (n.is_dir ? navigate(`/s/${token}/${n.id}`) : show(n))
  const path = list.data?.path ?? [root]
  const onSort = (k: SortKey) => prefs.set(k === prefs.sort ? { desc: !prefs.desc } : { sort: k, desc: k !== 'name' })
  return (
    <div className="public">
      <header className="topbar"><span className="brand"><Logo /><b translate="no">{localized(site.name, site.default_locale)}</b></span><div className="topbar-end"><ThemeButton /><LocaleMenu /></div></header>
      <main className="main">
        {root.is_dir ? (
          <div className="browser">
            <div className="toolbar">
              <div className="crumbs"><nav className="crumb-row">{path.map((n, i) => (
                <span key={n.id} className="crumb">{i > 0 && <Icon name="chevron_right" className="muted flip-rtl" />}
                  {i === path.length - 1 ? <h1 translate="no">{n.name}</h1> : <Link className="state" translate="no" to={i ? `/s/${token}/${n.id}` : `/s/${token}`}>{n.name}</Link>}</span>
              ))}</nav><small className="muted">{t('share.public.by', { name: info.data.owner_name })}</small></div>
              <div className="tools">
                <Button variant="tonal" icon="download" onClick={() => startDownload(`/api${base}/zip?id=${id}`)}>{t('share.public.downloadAll')}</Button>
                <Segmented label={t('files.listView')} value={prefs.view} onChange={(view) => prefs.set({ view })}
                  options={[{ value: 'list', icon: 'view_list', label: t('files.listView'), iconOnly: true }, { value: 'grid', icon: 'grid_view', label: t('files.gridView'), iconOnly: true }]} />
              </div>
            </div>
            <div className="split"><div className="items">
              <motion.div key={id + list.isSuccess} className="page" initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} transition={spring}>
                {list.isPending ? <Loading /> : list.error ? <Empty icon="error-fill" title={error(list.error)} /> : items.length === 0 ? <Empty icon="folder_open-fill" title={t('files.empty.folder')} />
                  : <Items items={items} grid={prefs.view === 'grid'} source={source} selected={NONE} sort={prefs.sort} desc={prefs.desc} onSort={onSort} onOpen={open} />}
              </motion.div>
            </div></div>
          </div>
        ) : (
          <motion.div className="single" data-id={root.id} initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }} transition={spring}>
            {root.has_thumb ? <img src={source.thumb(root)} alt="" /> : <FileIcon node={root} size={120} />}
            <h1 translate="no">{root.name}</h1>
            <p className="muted">{fmt.bytes(root.size)} · {t('share.public.by', { name: info.data.owner_name })}</p>
            <div className="row"><Button variant="tonal" icon="visibility" onClick={() => show(root)}>{t('files.preview')}</Button><Button variant="filled" icon="download" onClick={() => startDownload(source.content(root.id, true))}>{t('files.download')}</Button></div>
          </motion.div>
        )}
      </main>
      <Viewer node={files.find((n) => n.id === params.get('preview'))} nodes={files} source={source} onGo={show} onClose={() => show(null)} />
    </div>
  )
}
