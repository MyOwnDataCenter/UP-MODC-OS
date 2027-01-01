import {execFile} from 'node:child_process'
import {access, readFile, readdir, stat} from 'node:fs/promises'
import {basename, join} from 'node:path'

// Up Linux: Arch with X11, i3 and LightDM. Everything here is about its desktop. Omarchy's is in
// desktop-lock.mjs and hyprland.mjs.
export const UP_ROOT = '/usr/local/share/up'
const LOCK_TRIES = 5

const exists = (path) => access(path).then(() => true, () => false)

export async function detectUp({root = UP_ROOT, omarchy = '/usr/share/omarchy'} = {}) {
	if (!root || !(await exists(join(root, 'bin', 'up-update'))) || (omarchy && (await exists(omarchy)))) return null
	const version = (await readFile(join(root, 'version'), 'utf8').catch(() => '')).trim()
	return {root, version: version || null}
}

// Up Server has no desktop at all. Its installer leaves this note; install.sh and modc read it too.
export async function isHeadless({edition = '/etc/modc/edition'} = {}) {
	return !!edition && (await readFile(edition, 'utf8').catch(() => '')).trim() === 'server'
}

// This server runs while nobody is signed in, so its own environment has no DISPLAY. The running
// window manager's does, and only its own user (and root) can read it.
async function ownProcesses(name, {proc = '/proc', uid = process.getuid?.()} = {}) {
	const found = []
	for (const pid of await readdir(proc).catch(() => [])) {
		if (!/^\d+$/.test(pid)) continue
		const dir = join(proc, pid)
		if ((await readFile(join(dir, 'comm'), 'utf8').catch(() => '')).trim() !== name) continue
		if ((await stat(dir).catch(() => null))?.uid !== uid) continue
		found.push({pid: Number(pid), dir})
	}
	return found.sort((a, b) => b.pid - a.pid)
}

export async function findXSession(options = {}) {
	for (const {dir} of await ownProcesses('i3', options)) {
		const env = Object.fromEntries(
			(await readFile(join(dir, 'environ'), 'utf8').catch(() => ''))
				.split('\0')
				.filter((line) => line.includes('='))
				.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
		)
		if (!/^:\d+(\.\d+)?$/.test(env.DISPLAY ?? '')) continue
		return {display: env.DISPLAY, authority: env.XAUTHORITY || (env.HOME ? join(env.HOME, '.Xauthority') : null)}
	}
	return null
}

export const xSessionEnv = (session) => ({DISPLAY: session.display, ...(session.authority ? {XAUTHORITY: session.authority} : {})})
const setenv = (session) => Object.entries(xSessionEnv(session)).map(([key, value]) => `--setenv=${key}=${value}`)

// -rfbport 0 with -unixsock: no network port, only a socket in this user's own folder. x11vnc still
// opened its IPv6 port (5900, no password), so that is off by name, and the unit may only use local sockets.
export const shareArgs = (session, socket) => [
	'-norc',
	'-display',
	session.display,
	...(session.authority ? ['-auth', session.authority] : []),
	'-unixsock',
	socket,
	'-rfbport',
	'0',
	'-rfbportv6',
	'0',
	'-no6',
	'-forever',
	'-shared',
	'-nopw',
	'-quiet',
	'-noxdamage',
]

export function startUpShare({sh, session, socket}) {
	return sh('systemd-run', ['--user', '--collect', '--quiet', '--unit=omarchy-server-desktop-now', '--property=RestrictAddressFamilies=AF_UNIX', ...setenv(session), '/usr/bin/x11vnc', ...shareArgs(session, socket)])
}

// i3lock returns once the screen is covered, and the forking type makes systemd-run wait for that.
// It can't lock while an open menu holds the keyboard, so it is tried again. Up has nothing that
// answers `loginctl lock-session`, so that is never taken as an answer here.
export async function lockUpDesktop({sh, find = findXSession, locked = async () => (await ownProcesses('i3lock')).length > 0, wait = (ms) => new Promise((r) => setTimeout(r, ms))}) {
	const session = await find()
	if (!session) return 'no-desktop'
	let why = ''
	for (let i = 0; i < LOCK_TRIES; i++) {
		if (await locked()) return 'locked'
		if (i) await wait(2000)
		const r = await sh('systemd-run', ['--user', '--collect', '--quiet', '--service-type=forking', ...setenv(session), '/usr/bin/i3lock', '-c', '000000'], 15_000)
		if (await locked()) return 'locked'
		why = r.err?.trim() || why
	}
	throw new Error(`i3lock didn’t lock the screen${why ? `: ${why}` : ''}`)
}

const run = (cmd, args, options) => new Promise((resolve) => execFile(cmd, args, options, (error, out, err) => resolve({ok: !error, out: String(out ?? ''), err: String(err || error?.message || '')})))

// Runs one of Up's own commands in the desktop session, so the change shows at once.
export async function runInUpSession(cmd, args, {root = UP_ROOT, home, find = findXSession, exec = run} = {}) {
	const session = await find()
	const env = {HOME: home, UP_ROOT: root, PATH: `${join(root, 'bin')}:/usr/local/bin:/usr/bin`, ...(session ? xSessionEnv(session) : {})}
	// Switching a theme restarts Up's bar from inside the command. Only the command itself ends with it.
	// Up saves the choice last. Stopped before that, a slow computer is left with half a theme, so it gets ten minutes.
	const r = await exec('systemd-run', ['--user', '--wait', '--collect', '--quiet', '--pipe', '--property=KillMode=process', ...Object.entries(env).map(([key, value]) => `--setenv=${key}=${value}`), cmd, ...args], {timeout: 600_000})
	if (r.ok) return r.out ?? ''
	const why = r.err.trim().split('\n').pop()
	throw new Error(why && !why.startsWith('Command failed') ? why : `Up’s ${basename(cmd)} didn’t finish. Run it in a terminal on the server to see why.`)
}
