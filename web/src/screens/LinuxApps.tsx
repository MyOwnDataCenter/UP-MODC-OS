import {useEffect, useRef, useState, type FormEvent} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {queryProblem, useBrowserOnline} from '../connection'
import {useBootstrap} from '../data'
import {Icon} from '../icons'
import {plural} from '../plural'
import {AppIcon, Field, Sheet, SheetHeader, haptic, useToast} from '../ui'

type StoreId = 'arch' | 'flathub' | 'aur' | 'appimage' | 'download'
type LinuxApp = {store: StoreId; id: string; name: string; about: string; icon?: string; installed: boolean; fixed: boolean}
type Found = {apps: LinuxApp[]; silent: string[]; note?: string}
type Question = {kind: 'password' | 'yesno' | 'text'; text: string; usual?: 'yes' | 'no' | null}
type Job = {id: string; action: 'install' | 'remove'; store: StoreId; app: string; name: string; state: 'running' | 'done' | 'failed'; question: Question | null; asked: number; output: string}

const STORE: Record<StoreId, string> = {arch: 'Arch', flathub: 'Flathub', aur: 'AUR', appimage: 'AppImage', download: 'A file from the web'}
const JOB = ['linuxApps.job']

function useSlow(value: string, ms = 450) {
	const [slow, setSlow] = useState(value)
	useEffect(() => {
		const id = setTimeout(() => setSlow(value), ms)
		return () => clearTimeout(id)
	}, [value, ms])
	return slow
}

export function LinuxApps({q}: {q: string}) {
	const qc = useQueryClient()
	const toast = useToast()
	const online = useBrowserOnline()
	const words = useSlow(q.trim())
	const searching = words.length > 1
	const found = useQuery({
		queryKey: ['linuxApps.search', words],
		queryFn: () => query<Found>('linuxApps.search', {q: words}),
		enabled: searching,
		staleTime: 60_000,
	})
	const have = useQuery({queryKey: ['linuxApps.installed'], queryFn: () => query<Found>('linuxApps.installed'), enabled: !searching})
	const job = useQuery({
		queryKey: JOB,
		queryFn: () => query<Job | null>('linuxApps.job'),
		refetchInterval: (state) => (state.state.data?.state === 'running' ? 700 : false),
	})
	const [watching, setWatching] = useState(false)
	const running = job.data?.state === 'running'
	const seen = useRef('')
	useEffect(() => {
		const j = job.data
		if (!j) return
		if (j.state === 'running') seen.current = j.id
		else if (seen.current === j.id) {
			seen.current = ''
			void qc.invalidateQueries({queryKey: ['linuxApps.search']})
			void qc.invalidateQueries({queryKey: ['linuxApps.installed']})
			if (!watching) toast(j.state === 'done' ? `${j.name} is ${j.action === 'remove' ? 'removed' : 'installed'}` : `${j.name} isn’t ${j.action === 'remove' ? 'removed' : 'installed'}`, j.state !== 'done')
		}
	}, [job.data, watching, qc, toast])
	const start = useMutation({
		mutationFn: (app: LinuxApp) => mutate<Job>('linuxApps.start', {action: app.installed ? 'remove' : 'install', store: app.store, id: app.id, name: app.name}),
		onSuccess: (j) => {
			qc.setQueryData(JOB, j)
			setWatching(true)
		},
		onError: (e) => toast((e as Error).message, true),
	})
	const list = searching ? found : have
	const problem = queryProblem(list, online)
	const apps = list.data?.apps ?? []
	const silent = list.data?.silent ?? []
	const busy = (app: LinuxApp) => running && job.data!.store === app.store && job.data!.app === app.id
	return (
		<section className="linux-apps">
			{running && (
				<div className="glass card linux-job">
					<span className="spinner" />
					<span className="main">
						<b>{job.data!.action === 'remove' ? 'Removing' : 'Installing'} {job.data!.name}</b>
						<span className="muted">{job.data!.question ? 'It needs an answer from you' : 'It goes on if you leave this page'}</span>
					</span>
					<button className={`btn small${job.data!.question ? ' primary' : ''}`} onClick={() => (haptic(5), setWatching(true))}>
						{job.data!.question ? 'Answer' : 'Show'}
					</button>
				</div>
			)}
			<p className="muted on-wall linux-about">
				{searching
					? found.isLoading ? 'Searching Arch, Flathub and the AUR…' : silent.length > 0 ? `${silent.join(' and ')} didn’t answer, so ${silent.length > 1 ? 'their' : 'its'} apps are missing here.` : list.data?.note ?? plural(apps.length, 'app')
					: 'Programs for this server’s own desktop, not containers. Search above, or paste a link from Arch, Flathub or the AUR.'}
			</p>
			{problem && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{problem}
				</div>
			)}
			{list.isLoading && Array.from({length: 5}, (_, i) => <div key={i} className="skeleton" style={{height: 62, margin: '10px 0'}} />)}
			{!searching && apps.length > 0 && (
				<div className="section-head">
					<h2>On this server</h2>
				</div>
			)}
			{apps.length > 0 && (
				<div className="list-store screen-list glass">
					{apps.map((app) => (
						<div className="store-item" key={`${app.store}:${app.id}`}>
							<span className="store-main">
								<AppIcon src={app.icon || undefined} name={app.name} size={44} />
								<span className="t">
									<b>{app.name}</b>
									<span>{app.about}</span>
									<span className="store-trust">
										<span className="store-source">{STORE[app.store]}</span>
										{app.store === 'aur' && !app.installed && <span className="store-risk">Written by users</span>}
										{app.store === 'download' && <span className="store-risk">Not from a store</span>}
									</span>
								</span>
							</span>
							<span className="end">
								{app.fixed ? (
									<span className="muted linux-fixed">Part of the system</span>
								) : (
									<button
										className={`btn get${app.installed ? '' : ' primary'}`}
										disabled={running || start.isPending}
										aria-label={`${app.installed ? 'Remove' : 'Install'} ${app.name} from ${STORE[app.store]}`}
										onClick={() => (haptic(6), start.mutate(app))}
									>
										{busy(app) || (start.isPending && start.variables === app) ? <span className="spinner" style={{width: 14, height: 14}} /> : app.installed ? 'Remove' : 'Install'}
									</button>
								)}
							</span>
						</div>
					))}
				</div>
			)}
			{searching && found.data && apps.length === 0 && (
				<div className="glass empty">
					<span className="big">
						<Icon name="search" size={30} />
					</span>
					<b>No apps found</b>
					<span>Try a different search.</span>
				</div>
			)}
			{watching && job.data && <JobSheet job={job.data} onClose={() => setWatching(false)} />}
		</section>
	)
}

function JobSheet({job, onClose}: {job: Job; onClose: () => void}) {
	const qc = useQueryClient()
	const toast = useToast()
	const server = useBootstrap()?.server?.device || 'this server'
	const log = useRef<HTMLPreElement>(null)
	const [text, setText] = useState('')
	const removing = job.action === 'remove'
	useEffect(() => {
		const el = log.current
		if (el) el.scrollTop = el.scrollHeight
	}, [job.output, job.question])
	useEffect(() => setText(''), [job.asked, job.id])
	const send = useMutation({
		mutationFn: (answer: string | boolean) => mutate<Job>('linuxApps.answer', {asked: job.asked, answer}),
		onSuccess: (j) => qc.setQueryData(JOB, j),
		onError: (e) => (toast((e as Error).message, true), void qc.invalidateQueries({queryKey: JOB})),
		onSettled: () => setText(''),
	})
	const stop = useMutation({
		mutationFn: () => mutate<Job>('linuxApps.stop'),
		onSuccess: (j) => (qc.setQueryData(JOB, j), void qc.invalidateQueries({queryKey: JOB})),
		onError: (e) => toast((e as Error).message, true),
	})
	const asks = job.state === 'running' && !send.isPending ? job.question : null
	const submit = (e: FormEvent) => {
		e.preventDefault()
		haptic(6)
		send.mutate(text)
	}
	const title = job.state === 'running' ? `${removing ? 'Removing' : 'Installing'} ${job.name}` : job.state === 'done' ? `${job.name} is ${removing ? 'removed' : 'installed'}` : `${job.name} isn’t ${removing ? 'removed' : 'installed'}`
	return (
		<Sheet open onClose={onClose} label={title}>
			<SheetHeader
				icon={
					<span className="sheet-icon" style={{background: job.state === 'failed' ? 'var(--red)' : job.state === 'done' ? 'var(--green)' : 'var(--accent)'}}>
						<Icon name={job.state === 'failed' ? 'alert' : job.state === 'done' ? 'check' : removing ? 'trash' : 'download'} size={28} />
					</span>
				}
				title={title}
				subtitle={`${STORE[job.store]}, on ${server}`}
				onClose={onClose}
			/>
			<div className="screen linux-sheet">
				{asks?.kind === 'password' && (
					<form onSubmit={submit}>
						<Field
							label={`Your password on ${server}`}
							type="password"
							name="sudo-password"
							autoComplete="current-password"
							autoFocus
							value={text}
							onChange={(e) => setText(e.target.value)}
							error={/Sorry, try again\.\s*\n[^\n]*$/.test(job.output) ? 'That password isn’t right. Try again.' : undefined}
							hint="The one you sign in to the computer itself with. It goes to that computer and isn’t kept."
						/>
						<button className="btn primary" style={{width: '100%'}} disabled={!text}>
							Continue
						</button>
					</form>
				)}
				{asks?.kind === 'yesno' && (
					<div className="linux-ask" role="group" aria-label={asks.text}>
						<b>{asks.text}</b>
						<span className="linux-ask-buttons">
							<button className="btn" onClick={() => (haptic(6), send.mutate(false))}>
								No
							</button>
							<button className="btn primary" onClick={() => (haptic(6), send.mutate(true))}>
								Yes
							</button>
						</span>
					</div>
				)}
				{asks?.kind === 'text' && (
					<form onSubmit={submit}>
						<Field label={asks.text} value={text} autoFocus autoCapitalize="off" autoCorrect="off" onChange={(e) => setText(e.target.value)} hint="Leave it empty for the usual choice." />
						<button className="btn primary" style={{width: '100%'}}>
							Continue
						</button>
					</form>
				)}
				{job.state === 'running' && !asks && (
					<p className="muted linux-working">
						<span className="spinner" /> Working. You can close this; it goes on by itself.
					</p>
				)}
				{job.state === 'done' && !removing && <p className="prose">If it has a window, it’s in the Apps menu on the desktop of {server} now.</p>}
				{job.state === 'failed' && <p className="prose">Nothing was changed, or it didn’t finish. The reason is at the end here.</p>}
				<pre ref={log} className="linux-log" tabIndex={0} aria-label="What it’s doing">
					{job.output}
				</pre>
				{asks && (
					<button className="btn ghost" style={{width: '100%'}} disabled={stop.isPending} onClick={() => stop.mutate()}>
						Cancel
					</button>
				)}
			</div>
		</Sheet>
	)
}
