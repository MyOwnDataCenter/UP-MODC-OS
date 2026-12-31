import {execFile} from 'node:child_process'
import {access} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'

import {RpcError} from './rpc.mjs'
import {openShell} from './terminal.mjs'

// Get Apps in the web app. The work is done by bin/modc-get, the same program as on the desktop, in a
// terminal of its own: sudo asks for the password there, and nothing here can install without it. The job
// belongs to the server, not to the page, so a phone that locks its screen doesn't cut an install short.

const TOOL = fileURLToPath(new URL('../bin/modc-get', import.meta.url))
const NAME = {
	arch: /^[a-z0-9@_+][a-zA-Z0-9@._+-]{0,127}$/,
	aur: /^[a-z0-9@_+][a-zA-Z0-9@._+-]{0,127}$/,
	flathub: /^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z0-9_][A-Za-z0-9_-]*){2,}$/,
	appimage: /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/,
	download: /^https:\/\/[^\s"'`\\]{4,2000}$/,
}
const CAN = {install: ['arch', 'aur', 'flathub', 'download'], remove: ['arch', 'aur', 'flathub', 'appimage']}
const KEEP_LINES = 400
const UNANSWERED_MS = 10 * 60_000

// What a terminal would show, as plain lines: colours and cursor moves are dropped, and a line that is
// drawn again (a download's progress) replaces itself.
export function createTranscript(limit = KEEP_LINES) {
	const lines = ['']
	let held = ''
	let restart = false
	return {
		write(text) {
			let s = held + text
			held = ''
			// An escape sequence can be cut in two. Its start waits for the rest.
			const cut = s.search(/\u001b(?:\[[0-?]*[ -/]*|\][^\u0007\u001b]*|)$/)
			if (cut >= 0 && s.length - cut < 200) {
				held = s.slice(cut)
				s = s.slice(0, cut)
			}
			s = s
				.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
				.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
				.replace(/\u001b[()][A-Z0-9]|\u001b[=>78cDEHM\\]/g, '')
			for (const ch of s) {
				if (ch === '\n') {
					restart = false
					lines.push('')
					if (lines.length > limit) lines.shift()
				} else if (ch === '\r') restart = true
				else if (ch === '\b') lines[lines.length - 1] = lines.at(-1).slice(0, -1)
				else if (ch >= ' ' || ch === '\t') {
					if (restart) lines[lines.length - 1] = ''
					restart = false
					if (lines.at(-1).length < 2000) lines[lines.length - 1] += ch
				}
			}
		},
		text: () => lines.join('\n').trimEnd(),
		last: () => lines.at(-1),
	}
}

// The unfinished last line is a question when it looks like one. Anything else is just output on its way.
export function questionIn(line) {
	const text = String(line ?? '').trim()
	if (!text) return null
	if (/(?:^\[sudo\] password for \S+|^(?:\S+'s )?password(?: for \S+)?):$/i.test(text)) return {kind: 'password', text: 'Password'}
	const yesNo = /^(.*?)\s*\[([yY])\/([nN])\]\s*:?$/.exec(text)
	if (yesNo) return {kind: 'yesno', text: yesNo[1].replace(/^(?:::|==>)\s*/, ''), usual: yesNo[2] === 'Y' ? 'yes' : yesNo[3] === 'N' ? 'no' : null}
	const pick = /^(?:.*?)(Enter a (?:number|selection)[^:]*):$/i.exec(text)
	if (pick) return {kind: 'text', text: pick[1]}
	return null
}

export function createLinuxApps({up, tool = TOOL, python = '/usr/bin/python3', open = openShell, exec = execFile, now = Date.now, unansweredMs = UNANSWERED_MS} = {}) {
	let job = null
	const env = {...process.env, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8', MODC_GET_WEB: '1', PAGER: 'cat', PATH: `/usr/local/bin:/usr/bin:${process.env.PATH ?? ''}`}
	delete env.DISPLAY
	delete env.WAYLAND_DISPLAY

	const here = async () => {
		if (!up) throw new RpcError('PRECONDITION_FAILED', 'Linux apps can be installed from here on Up Linux only.')
		await access(tool).catch(() => {
			throw new RpcError('PRECONDITION_FAILED', 'Get Apps isn’t installed on this server. Run the installer again.')
		})
	}
	const read = (args) =>
		new Promise((resolve, reject) =>
			exec(python, [tool, ...args], {timeout: 45_000, maxBuffer: 16 * 1024 * 1024, env}, (error, stdout) => {
				try {
					resolve(JSON.parse(String(stdout)))
				} catch {
					reject(new RpcError('BAD_GATEWAY', error?.killed ? 'The search took too long. Try again.' : 'Couldn’t read the app list on this server.'))
				}
			}),
		)

	const view = () => {
		if (!job) return null
		const {id, action, store, app, name, state, startedAt, endedAt} = job
		return {id, action, store, app, name, state, startedAt, endedAt, question: job.question, asked: job.asked, output: job.transcript.text()}
	}
	const look = () => {
		if (!job || job.state !== 'running') return
		const question = questionIn(job.transcript.last())
		if (question && !job.question) {
			job.asked++
			clearTimeout(job.waiting)
			job.waiting = setTimeout(stopJob, unansweredMs, job)
			job.waiting.unref?.()
		}
		job.question = question
	}
	const stopJob = (which) => {
		if (which.state === 'running' && which.child.stdin.writable) which.child.stdin.write('\u0003')
	}

	return {
		search: async (input) => {
			await here()
			const q = String(input?.q ?? '').trim().slice(0, 400)
			return q.length < 2 ? {apps: [], silent: []} : read(['--search', '--json', q])
		},
		installed: async () => (await here(), read(['--list', '--json'])),
		job: () => view(),
		start: async (input) => {
			await here()
			const action = input?.action === 'remove' ? 'remove' : 'install'
			const store = String(input?.store ?? '')
			const app = String(input?.id ?? '')
			if (!CAN[action].includes(store) || !NAME[store].test(app)) throw new RpcError('BAD_REQUEST', 'That app can’t be found.')
			if (job?.state === 'running') throw new RpcError('CONFLICT', `${job.name} isn’t finished yet. Only one app at a time.`)
			const command = store === 'download' ? ['--file', app] : [`--${action}`, store, app]
			const child = open({cols: 100, rows: 40, command: [python, tool, ...command], env})
			const mine = {
				id: `${now()}`,
				action,
				store,
				app,
				name: String(input?.name ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, 120) || app,
				state: 'running',
				startedAt: now(),
				endedAt: null,
				question: null,
				asked: 0,
				transcript: createTranscript(),
				child,
				waiting: null,
			}
			job = mine
			const decoder = new TextDecoder()
			const heard = (chunk) => {
				mine.transcript.write(decoder.decode(chunk, {stream: true}))
				if (job === mine) look()
			}
			child.stdin.on('error', () => {})
			child.stdout.on('data', heard)
			child.stderr.on('data', heard)
			const over = (ok) => {
				if (mine.state !== 'running') return
				clearTimeout(mine.waiting)
				Object.assign(mine, {state: ok ? 'done' : 'failed', question: null, endedAt: now()})
			}
			child.on('error', () => over(false))
			child.on('close', (code) => over(code === 0))
			return view()
		},
		answer: (input) => {
			const asked = job?.question
			// The page can be a moment behind. An answer only goes to the question it was given for,
			// so a password never lands in a line that is shown.
			if (!job || job.state !== 'running' || !asked || input?.asked !== job.asked) throw new RpcError('CONFLICT', 'That question is over. Look at what it asks now.')
			let text
			if (asked.kind === 'yesno') text = input.answer === true ? 'y' : 'n'
			else {
				text = String(input?.answer ?? '')
				if (text.length > 1024 || /[\u0000-\u001f\u007f]/.test(text)) throw new RpcError('BAD_REQUEST', 'That can’t be typed here.')
			}
			clearTimeout(job.waiting)
			job.question = null
			// What was asked stays in the log as a finished line, so it isn't taken for a new question.
			if (asked.kind === 'password') job.transcript.write('\n')
			job.child.stdin.write(`${text}\n`)
			return view()
		},
		// Only while it waits for an answer. Cutting off a package manager halfway can leave the system broken.
		stop: () => {
			if (job?.state !== 'running') return view()
			if (!job.question) throw new RpcError('CONFLICT', 'It’s working on the system now, and stopping halfway could break it. Wait until it finishes or asks something.')
			stopJob(job)
			return view()
		},
	}
}
