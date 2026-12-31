import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {createApps} from '../omarchyd/apps.mjs'
import {createHelper, lightdmSignInConfig} from '../helper/helper.mjs'
import {parseThemeColors} from '../omarchyd/omarchy-theme.mjs'
import {detectUp, findXSession, lockUpDesktop, shareArgs, startUpShare, runInUpSession} from '../omarchyd/up-desktop.mjs'
import {createUpTheme} from '../omarchyd/up-theme.mjs'
import {offerPlugins, toolsFor} from '../omarchyd/assistant/tools.mjs'
import {installerPackages} from '../omarchyd/updater.mjs'

const temp = () => mkdtemp(join(os.tmpdir(), 'modc-up-'))
const session = {display: ':0', authority: '/home/chris/.Xauthority'}
const user = {name: 'chris', uid: 1000, gid: 1000, home: '/home/chris'}

test('Up is recognised by its updater, and never when Omarchy is there', async () => {
	const dir = await temp()
	try {
		assert.equal(await detectUp({root: dir, omarchy: null}), null)
		await mkdir(join(dir, 'bin'))
		await writeFile(join(dir, 'bin', 'up-update'), '')
		await writeFile(join(dir, 'version'), '0.6.6\n')
		assert.deepEqual(await detectUp({root: dir, omarchy: join(dir, 'none')}), {root: dir, version: '0.6.6'})
		assert.equal(await detectUp({root: dir, omarchy: dir}), null)
		assert.equal(await detectUp({root: null}), null)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('the X session comes from the running i3, and only from this user’s', async () => {
	const proc = await temp()
	const uid = process.getuid()
	try {
		const add = async (pid, comm, environ) => {
			await mkdir(join(proc, pid))
			await writeFile(join(proc, pid, 'comm'), `${comm}\n`)
			await writeFile(join(proc, pid, 'environ'), environ)
		}
		await add('10', 'bash', 'DISPLAY=:9\0')
		assert.equal(await findXSession({proc, uid}), null)
		await add('20', 'i3', 'HOME=/home/chris\0DISPLAY=:0\0')
		assert.deepEqual(await findXSession({proc, uid}), session)
		assert.equal(await findXSession({proc, uid: uid + 1}), null)
		await add('30', 'i3', 'DISPLAY=evil:0 -rfbport 5900\0')
		assert.deepEqual(await findXSession({proc, uid}), session, 'only a local display is taken')
	} finally {
		await rm(proc, {recursive: true, force: true})
	}
})

test('screen sharing opens no network port', () => {
	const args = shareArgs(session, '/run/x.sock')
	assert.equal(args[args.indexOf('-rfbport') + 1], '0')
	assert.equal(args[args.indexOf('-rfbportv6') + 1], '0')
	assert.equal(args[args.indexOf('-unixsock') + 1], '/run/x.sock')
	assert.equal(args[args.indexOf('-auth') + 1], session.authority)
})

test('locking: only a running i3lock counts as locked', async () => {
	let on = false
	const calls = []
	const base = {find: async () => session, locked: async () => on, wait: async () => {}}
	const sh = async (cmd, args) => (calls.push([cmd, ...args].join(' ')), (on = calls.length === 2), {ok: true, out: '', err: ''})
	assert.equal(await lockUpDesktop({...base, sh}), 'locked')
	assert.equal(calls.length, 2, 'tried again after a start that locked nothing')
	assert.match(calls[0], /--service-type=forking --setenv=DISPLAY=:0 --setenv=XAUTHORITY=\/home\/chris\/\.Xauthority \/usr\/bin\/i3lock/)
	assert.ok(!calls.some((c) => c.includes('loginctl')))
	on = false
	await assert.rejects(lockUpDesktop({...base, sh: async () => ({ok: false, out: '', err: 'no keyboard'})}), /didn’t lock the screen: no keyboard/)
	assert.equal(await lockUpDesktop({...base, find: async () => null, sh}), 'no-desktop')
})

function lightdmMachine({member = false, starts = true} = {}) {
	const main = '[Seat:*]\nuser-session=i3-up\n'
	const files = new Map([['/etc/lightdm/lightdm.conf', main], ['/etc/lightdm/lightdm.conf.d/50-x.conf', '[Seat:*]\nxserver-command=X -a\n'], ['/usr/share/xsessions/i3-up.desktop', '']])
	const groups = new Set(member ? ['chris', 'autologin'] : ['chris'])
	let signedIn = false
	let at = null
	const fs = {
		readFile: async (p) => {
			if (!files.has(p)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
			return files.get(p)
		},
		writeFile: async (p, t) => void files.set(p, t),
		mkdir: async () => {},
		readdir: async () => ['50-x.conf'],
	}
	const run = async (cmd, args) => {
		if (cmd === 'rm') for (const f of args.slice(1)) files.delete(f)
		if (cmd === 'id') return [...groups].join(' ')
		if (cmd === 'gpasswd') args[0] === '-a' ? groups.add('autologin') : groups.delete('autologin')
		if (cmd === 'loginctl') return args[0] === 'list-sessions' ? (signedIn ? '1 1000 chris seat0\n' : '') : 'Name=chris\nType=x11\nState=active\nClass=user\n'
		if (cmd === 'systemctl' && args[0] === 'is-active') return args[1] === 'lightdm.service' ? 'active\n' : 'inactive\n'
		if (cmd === 'systemctl' && args[0] === 'restart') {
			at = {unit: args[1], once: files.get('/run/modc-sign-in/lightdm.conf'), dropin: files.get('/run/systemd/system/lightdm.service.d/zz-modc-sign-in.conf'), member: groups.has('autologin')}
			if (!starts) throw new Error('lightdm failed')
			signedIn = true
		}
		return ''
	}
	return {h: createHelper({user, fs, run}), files, groups, main, at: () => at}
}

test('LightDM: signs in once from /run, and leaves nothing behind', async () => {
	for (const member of [false, true]) {
		const m = lightdmMachine({member})
		assert.equal(await m.h.handle('desktop-sign-in'), 'signed-in')
		assert.equal(m.at().unit, 'lightdm.service')
		assert.match(m.at().dropin, /ExecStart=\nExecStart=\/usr\/bin\/lightdm --config \/run\/modc-sign-in\/lightdm\.conf/)
		assert.match(m.at().once, /xserver-command=X -a[\s\S]*user-session=i3-up[\s\S]*autologin-user=chris\n/)
		assert.equal(m.at().member, true)
		assert.equal(m.groups.has('autologin'), member, 'a membership that was there stays, a lent one goes')
		assert.equal(m.files.get('/etc/lightdm/lightdm.conf'), m.main)
		assert.ok(![...m.files.keys()].some((f) => f.startsWith('/run/')))
	}
})

test('LightDM: a failed start still takes the one-time sign-in away', async () => {
	const m = lightdmMachine({starts: false})
	await assert.rejects(m.h.handle('desktop-sign-in'))
	assert.equal(m.groups.has('autologin'), false)
	assert.ok(![...m.files.keys()].some((f) => f.startsWith('/run/')))
})

test('LightDM: the one-time sign-in comes after every other setting', () => {
	assert.ok(lightdmSignInConfig(['[Seat:*]\nautologin-user=other'], 'chris').trimEnd().endsWith('autologin-session=i3-up'))
})

test('themes: Up’s own, with their pictures, switched by Up’s commands', async () => {
	const dir = await temp()
	const [root, home] = [join(dir, 'up'), join(dir, 'home')]
	try {
		await mkdir(join(root, 'configs/themes'), {recursive: true})
		await mkdir(join(root, 'configs/backgrounds/dusk/light'), {recursive: true})
		await mkdir(join(home, '.config'), {recursive: true})
		const toml = '[colors]\nbackground = "#101010"\nforeground = "#EEEEEE"\naccent = "#67E8F9"\nblack = "#000000"\nbright_black = "#475569"\n'
		await writeFile(join(root, 'configs/themes/dusk.toml'), toml)
		await writeFile(join(root, 'configs/themes/dusk-light.toml'), toml)
		const picture = join(root, 'configs/backgrounds/dusk/light/001.jpg')
		await writeFile(picture, 'x')
		await writeFile(join(home, '.config/up-theme'), 'dusk\n')
		await writeFile(join(home, '.config/up-background'), `${picture}\n`)
		const ran = []
		const t = createUpTheme({home, root, run: async (...call) => void ran.push(call)})
		const all = await t.themes()
		assert.deepEqual(all.installed.map((x) => [x.slug, x.current, x.preview]), [['dusk', true, false], ['dusk-light', false, true]])
		assert.equal(all.system, 'up')
		assert.equal((await t.colors()).palette.brightBlack, '#475569')
		const listed = await t.list()
		assert.equal(listed.groups.length, 1)
		assert.equal(listed.current, listed.groups[0].items[0].id)
		await t.setBackground(listed.current, 'dusk-light')
		assert.deepEqual(ran, [['up-switch-theme', ['--theme', 'dusk-light']], ['up-select-desktop-image', ['--image', picture]]])
		await assert.rejects(t.setTheme('../dusk'), {code: 'NOT_FOUND'})
		// "dusk" has colours only, so the wallpaper stays.
		ran.length = 0
		await t.setTheme('dusk')
		for (let i = 0; i < 100 && ran.length < 2; i++) await new Promise((r) => setTimeout(r, 10))
		assert.deepEqual(ran, [['up-switch-theme', ['--theme', 'dusk']], ['up-select-desktop-image', ['--image', picture]]])
		// Nobody picked a wallpaper yet: the one Up shows is the first it lists.
		await rm(join(home, '.config/up-background'))
		ran.length = 0
		const fresh = createUpTheme({home, root, run: async (...call) => (ran.push(call), call[1][0] === '--list' ? '/pictures/first.jpg\n/pictures/second.jpg\n' : '')})
		await fresh.setTheme('dusk')
		for (let i = 0; i < 100 && ran.length < 3; i++) await new Promise((r) => setTimeout(r, 10))
		assert.deepEqual(ran.at(-1), ['up-select-desktop-image', ['--image', '/pictures/first.jpg']])
		await assert.rejects(t.installTheme('x'), {code: 'PRECONDITION_FAILED'})
		assert.equal(await t.findCommand('omarchy-theme-set'), null)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('the muted colour is read from Omarchy’s newer files too', () => {
	assert.equal(parseThemeColors('background = "#1a1b26"\nmuted = "#414868"\n').palette.brightBlack, '#414868')
})

test('the updater never asks for a package only the other desktop has', async () => {
	const packages = installerPackages(await readFile(new URL('../install.sh', import.meta.url), 'utf8'))
	assert.ok(packages.includes('podman'))
	assert.ok(!packages.includes('wayvnc') && !packages.includes('x11vnc'))
})

test('the assistant is offered no plugin tools on Up', () => {
	const names = () => toolsFor('owner').map((t) => t.name)
	assert.ok(names().includes('omarchy_installPlugin'))
	try {
		offerPlugins(false)
		assert.ok(!names().some((n) => /plugin/i.test(n)))
		assert.ok(names().includes('omarchy_setTheme'))
	} finally {
		offerPlugins(true)
	}
})

test('install.sh: apps wait for a network at startup, but never forever', async () => {
	const script = await readFile(new URL('../install.sh', import.meta.url), 'utf8')
	const line = /^ExecStartPre=\/bin\/sh -c '(n=0;.*)'$/m.exec(script)?.[1]
	assert.ok(line)
	const go = (routes) => spawnSync('sh', ['-c', `t=0; sleep() { t=$((t + 1)); }; ip() { ${routes}; }; ${line}; echo $t`], {encoding: 'utf8', timeout: 20_000}).stdout.trim()
	assert.equal(go('echo default via 10.0.0.1'), '0')
	assert.equal(go('[ "$1" = -6 ] && echo default via fe80::1'), '0')
	assert.equal(go('true'), '60')
})

test('the app window: which pages it keeps, and which go to the browser', () => {
	const py = `
import importlib.machinery, importlib.util, json, sys
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader('app', sys.argv[1])
m = importlib.util.module_from_spec(importlib.util.spec_from_loader('app', loader)); loader.exec_module(m)
hosts = {'localhost', '192.168.1.5'}
print(json.dumps({
 'where': [m.where(u, hosts) for u in ['http://localhost:8096/', 'https://192.168.1.5:9000/x', 'about:blank', '', 'https://example.com', 'http://localhost.example.com/', 'http://localhost@example.com/', 'file:///etc/passwd', 'http://[bad']],
 'opens': [m.opens_outside(u) for u in ['https://a.b', 'mailto:a@b.c', 'file:///etc/passwd', 'ssh://a', 'steam://run/1']],
 'names': [m.free_name('/d', n, lambda p: p == '/d/a.zip') for n in ['a.zip', '../../x', '.bashrc', '']],
 'soft': [m.software_rendering([], False), m.software_rendering(['renderD128'], False), m.software_rendering(['renderD128'], True)],
 'port': [m.origin_port({'MODC_PORT': '81'}), m.origin_port({'HOME': '/x'}, sys.argv[2]), m.origin_port({}, '/none')],
}))`
	const unit = join(os.tmpdir(), `modc-unit-${process.pid}`)
	const r = spawnSync('sh', ['-c', 'printf "ExecStart=node cli.mjs --port 7799 --data x\\n" > "$2"; python3 -c "$0" "$1" "$2"; rm -f "$2"', py, new URL('../bin/modc-app', import.meta.url).pathname, unit], {encoding: 'utf8'})
	assert.equal(r.status, 0, r.stderr)
	const got = JSON.parse(r.stdout)
	assert.deepEqual(got.where, ['here', 'here', 'blank', 'blank', 'outside', 'outside', 'outside', 'outside', 'outside'])
	assert.deepEqual(got.opens, [true, true, false, false, false])
	assert.deepEqual(got.names, ['/d/a (1).zip', '/d/x', '/d/bashrc', '/d/download'])
	assert.deepEqual(got.soft, [true, false, true])
	assert.deepEqual(got.port, [81, 7799, 7780])
})

test('an app that uses one port number for TCP and UDP installs', async () => {
	const dir = await temp()
	const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {cwd, stdio: 'pipe'}).toString()
	let apps
	const runtime = process.env.XDG_RUNTIME_DIR
	const host = process.env.DOCKER_HOST
	try {
		const store = join(dir, 'store')
		await mkdir(join(store, 'pair'), {recursive: true})
		await writeFile(join(store, 'omarchy-app-store.yml'), 'id: s\nname: S\n')
		const probe = net.createServer()
		const port = await new Promise((r) => probe.listen(0, '0.0.0.0', () => r(probe.address().port)))
		await new Promise((r) => probe.close(r))
		await writeFile(join(store, 'pair/omarchy-app.yml'), 'manifestVersion: 1\nid: pair\nname: Pair\n')
		await writeFile(join(store, 'pair/docker-compose.yml'), `services:\n  a:\n    image: x/y:1\n    ports:\n      - "${port}:${port}"\n      - "${port}:${port}/udp"\n`)
		git(store, 'init', '-q', '-b', 'main')
		git(store, 'add', '-A')
		git(store, 'commit', '-qm', 'x')
		delete process.env.DOCKER_HOST
		process.env.XDG_RUNTIME_DIR = join(dir, 'run')
		await mkdir(join(dir, 'run/podman'), {recursive: true})
		await writeFile(join(dir, 'run/podman/podman.sock'), '')
		const run = async (cmd, args, o = {}) => (cmd === 'git' ? execFileSync('git', args, {cwd: o.cwd, stdio: 'pipe'}).toString() : cmd === 'podman' && args[0] === 'info' ? '{}' : '')
		apps = createApps({dataDir: join(dir, 'data'), home: join(dir, 'home'), allowFileStores: true, defaultStores: [], run, firewall: {open: async () => {}, close: async () => {}}})
		await apps.procedures['appStore.addRepository'].run({url: `file://${store}`})
		await apps.procedures['apps.install'].run({appId: 'pair', grant: []}, {})
		let app
		for (let i = 0; i < 100; i++) {
			app = (await apps.procedures['apps.list'].run({}, {})).find((a) => a.id === 'pair')
			if (app && app.state !== 'installing') break
			await new Promise((r) => setTimeout(r, 50))
		}
		assert.equal(app.error ?? '', '')
		const text = await readFile(join(dir, 'data/apps/installed/pair/compose.omarchy.yml'), 'utf8')
		assert.ok(text.includes(`${port}:${port}/udp`) && text.match(new RegExp(`${port}:${port}`, 'g')).length === 2)
	} finally {
		await apps?.close?.()
		runtime === undefined ? delete process.env.XDG_RUNTIME_DIR : (process.env.XDG_RUNTIME_DIR = runtime)
		if (host !== undefined) process.env.DOCKER_HOST = host
		await rm(dir, {recursive: true, force: true})
	}
})

test('install.sh: on Up, Up’s updater runs without restarting the computer', async () => {
	const dir = await temp()
	try {
		const script = await readFile(new URL('../install.sh', import.meta.url), 'utf8')
		const block = script.slice(script.indexOf('UP_UPDATE='), script.indexOf('kernel_modules()'))
		await mkdir(join(dir, 'up/bin'), {recursive: true})
		await writeFile(join(dir, 'up/bin/up-update'), 'echo "ran $* reboot=$UP_FINISH_REBOOT_CMD"\n')
		const go = (root) => spawnSync('bash', ['-c', `set -eu; sudo() { "$@"; }\n${block}\necho "$screen_pkg"; if on_up; then up_system_update; fi`], {env: {PATH: '/usr/bin:/bin', UP_ROOT: root}, encoding: 'utf8'}).stdout
		assert.equal(go(join(dir, 'up')), 'x11vnc\nran -y reboot=/usr/bin/true\n')
		assert.equal(go(join(dir, 'none')), 'wayvnc\n')
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('install.sh: a terminal that blocks sudo is left for one that does not, once', async () => {
	const dir = await temp()
	try {
		const bin = join(dir, 'bin')
		await mkdir(bin)
		await writeFile(join(dir, 'status'), 'Name:\tbash\nNoNewPrivs:\t1\n')
		const stub = (name, body) => writeFile(join(bin, name), `#!/bin/bash\n${body}\n`, {mode: 0o755})
		await stub('pacman', 'exit 0')
		await stub('systemctl', 'exit 0')
		await stub('id', 'echo 1000')
		await stub('systemd-run', `printf '%s\\n' "$@" >${dir}/ran; exit 7`)
		await stub('curl', 'echo "# downloaded"')
		const script = new URL('../install.sh', import.meta.url).pathname
		const env = {HOME: dir, PATH: `${bin}:/usr/bin:/bin`, MODC_PROC_STATUS: join(dir, 'status'), OMARCHY_SERVER_PORT: '7790'}
		for (const command of [`bash ${script} --private`, `cat ${script} | bash -s -- --private`]) {
			const r = spawnSync('bash', ['-c', command], {env, encoding: 'utf8', timeout: 20_000, detached: true})
			assert.equal(r.status, 7, r.stderr)
			const ran = (await readFile(join(dir, 'ran'), 'utf8')).trim().split('\n')
			assert.ok(ran.includes('--user') && ran.includes('--wait') && ran.includes('--setenv=OMARCHY_SERVER_PORT=7790'))
			assert.equal(ran.at(-1), '--private')
		}
		const again = spawnSync('bash', [script], {env: {...env, MODC_MOVED: '1'}, encoding: 'utf8', timeout: 20_000, detached: true})
		assert.equal(again.status, 1)
		assert.match(again.stderr, /sudo is blocked in this terminal/)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

const tools = ['Xvfb', 'i3', 'i3lock', 'x11vnc', 'xauth'].every((x) => spawnSync('sh', ['-c', `command -v ${x}`]).status === 0)
test('a real i3 desktop is found, shared on a private socket, and locked', {skip: !tools && 'Xvfb, i3, i3lock, x11vnc and xauth are needed', timeout: 60_000}, async () => {
	const dir = await temp()
	const children = []
	const keep = (child) => (children.push(child), child)
	try {
		const display = `:${90 + (process.pid % 400)}`
		const authority = join(dir, 'auth')
		execFileSync('xauth', ['-f', authority, 'add', display, '.', '0123456789abcdef0123456789abcdef'], {stdio: 'ignore'})
		await writeFile(join(dir, 'i3.conf'), '# i3 config file (v4)\nfont pango:monospace 8\n')
		keep(spawn('Xvfb', [display, '-auth', authority, '-screen', '0', '800x600x24', '-nolisten', 'tcp'], {stdio: 'ignore'}))
		const env = {...process.env, HOME: dir, DISPLAY: display, XAUTHORITY: authority}
		await new Promise((r) => setTimeout(r, 1000))
		const i3 = keep(spawn('i3', ['-c', join(dir, 'i3.conf')], {env, stdio: 'ignore'}))
		await new Promise((r) => setTimeout(r, 1000))
		const found = await findXSession()
		assert.deepEqual(found, {display, authority})

		// systemd-run stand-in: the same command and settings, without needing a user service manager.
		const sh = async (_cmd, args) => {
			const at = args.findIndex((a) => a.startsWith('/usr/bin/'))
			const extra = Object.fromEntries(args.filter((a) => a.startsWith('--setenv=')).map((a) => a.slice(9)).map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]))
			const child = keep(spawn(args[at], args.slice(at + 1), {env: {HOME: dir, PATH: process.env.PATH, ...extra}, stdio: 'ignore'}))
			if (!args.includes('--service-type=forking')) return {ok: true, out: '', err: ''}
			return new Promise((resolve) => child.on('exit', (code) => resolve({ok: code === 0, out: '', err: ''})))
		}
		const socket = join(dir, 'vnc.sock')
		await startUpShare({sh, session: found, socket})
		for (let i = 0; i < 40 && !(await stat(socket).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 250))
		const hello = await new Promise((resolve, reject) => net.connect(socket).once('data', (d) => resolve(String(d))).once('error', reject))
		assert.match(hello, /^RFB 003/)
		const vnc = children.at(-1).pid
		const inodes = new Set(execFileSync('sh', ['-c', `ls -l /proc/${vnc}/fd | grep -o 'socket:\\[[0-9]*' | cut -d[ -f2`], {encoding: 'utf8'}).trim().split('\n'))
		const listening = (await readFile('/proc/net/tcp', 'utf8') + (await readFile('/proc/net/tcp6', 'utf8').catch(() => ''))).split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f[3] === '0A' && inodes.has(f[9]))
		assert.deepEqual(listening, [], 'x11vnc listens on no network port')

		assert.equal(await lockUpDesktop({sh}), 'locked')
		assert.equal(await lockUpDesktop({sh: async () => assert.fail('already locked')}), 'locked')
		assert.equal(i3.exitCode, null)
	} finally {
		// i3lock goes with its X server. Never kill it by name: that could unlock a real screen.
		for (const child of children.reverse()) child.kill('SIGKILL')
		await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200})
	}
})

test('Omarchy’s colour themes for Up are complete, bring no pictures and keep Omarchy’s licence', async () => {
	const dir = fileURLToPath(new URL('../themes/up/', import.meta.url))
	const files = await readdir(dir)
	const themes = files.filter((f) => f.endsWith('.toml'))
	assert.equal(themes.length, 24)
	assert.deepEqual(files.filter((f) => !f.endsWith('.toml')), ['LICENSE'])
	for (const file of themes) {
		const colors = parseThemeColors(await readFile(join(dir, file), 'utf8'))
		assert.ok(colors.background && colors.foreground && colors.accent, file)
		assert.equal(Object.keys(colors.palette).length, 8, file)
	}
})

test('a theme switch on a slow computer is not stopped halfway', async () => {
	let given
	await runInUpSession('/x/bin/up-switch-theme', ['--theme', 'nord'], {home: '/home/casey', find: async () => null, exec: async (_cmd, _args, options) => ((given = options), {ok: true, out: ''})})
	assert.ok(given.timeout >= 600_000)
})

const python = (name, code, ...args) => {
	const py = `
import importlib.machinery, importlib.util, json, sys
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader('m', sys.argv[1])
m = importlib.util.module_from_spec(importlib.util.spec_from_loader('m', loader)); loader.exec_module(m)
print(json.dumps(${code}))`
	const r = spawnSync('python3', ['-c', py, fileURLToPath(new URL(`../bin/${name}`, import.meta.url)), ...args], {encoding: 'utf8'})
	assert.equal(r.status, 0, r.stderr)
	return JSON.parse(r.stdout)
}

test('Get Apps: links and files go to the right place, and nothing else does', () => {
	const at = (text) => python('modc-get', 'm.understand(sys.argv[2])', text)
	assert.deepEqual(at('https://aur.archlinux.org/packages/spotify'), ['aur', 'spotify'])
	assert.deepEqual(at('https://archlinux.org/packages/extra/x86_64/gimp/'), ['arch', 'gimp'])
	assert.deepEqual(at('https://flathub.org/en/apps/org.gimp.GIMP'), ['flathub', 'org.gimp.GIMP'])
	assert.deepEqual(at('https://github.com/obsproject/obs-studio'), ['search', 'obs-studio'])
	assert.equal(at('https://example.com/Foo-x86_64.AppImage')[0], 'download')
	assert.equal(at('http://example.com/Foo.AppImage')[0], 'unknown')
	assert.equal(at('/etc/passwd')[0], 'unknown')
	assert.deepEqual(python('modc-get', '[m.package_name(n) for n in ["code_1.99.0-1_amd64.deb", "google-chrome-stable_current_amd64.deb", "zoom_x86_64.rpm"]]'), ['code', 'google-chrome', 'zoom'])
	// A name never becomes an option, a path or a second command.
	assert.deepEqual(python('modc-get', '[m.name_ok(s, n) for s, n in [("arch", "gimp"), ("aur", "--noconfirm"), ("arch", "a;b"), ("flathub", "../x"), ("appimage", "../x"), ("flathub", "org.gimp.GIMP"), ("other", "x")]]'), [true, false, false, false, false, true, false])
})

test('Get Apps: what was typed comes first, then the safer store', () => {
	const rows = python('modc-get', `[r["store"] + ":" + r["id"] for r in m.rank(
 m.parse_aur({"results": [{"Name": "gimp-git", "NumVotes": 9}, {"Name": "--bad"}]})
 + m.parse_flathub({"hits": [{"app_id": "org.gimp.GIMP", "name": "GNU Image Manipulation Program"}, {"app_id": "org.only.Arm", "name": "gimp", "arches": ["aarch64"]}]}, "x86_64")
 + m.parse_pacman("extra/gimp 3.0-1 [installed]\\n    Image editor\\nextra/xgimp 1-1\\n    x\\n"), ["gimp"])]`)
	assert.deepEqual(rows, ['arch:gimp', 'flathub:org.gimp.GIMP', 'aur:gimp-git', 'arch:xgimp'])
	assert.deepEqual(python('modc-get', '[bool(m.KEEP.fullmatch(n)) for n in ["linux", "linux-aarch64", "i3-wm", "xorg-server", "gimp"]]'), [true, true, true, true, false])
})

test('mouse and keyboard mode: i3 accepts both, on top of Up’s own shortcuts', {skip: spawnSync('i3', ['--version']).status !== 0 && 'i3 is needed'}, async (t) => {
	const dir = await mkdtemp(join(os.tmpdir(), 'modc-mode-'))
	t.after(() => rm(dir, {recursive: true, force: true}))
	for (const mode of ['keyboard', 'mouse']) {
		const text = python('modc-mode', 'm.config_for(sys.argv[2], "/home/casey/.local/bin/modc")', mode)
		const file = join(dir, `${mode}.conf`)
		await writeFile(file, `# i3 config file (v4)\nfont pango:monospace 8\n${text}`)
		assert.equal(spawnSync('i3', ['-C', '-c', file], {encoding: 'utf8'}).status, 0)
		assert.equal(python('modc-mode', 'm.current(sys.argv[2])', file), mode)
		assert.equal(/--taskbar/.test(text), mode === 'mouse')
	}
	assert.equal(python('modc-mode', 'm.current("/none")'), 'keyboard')
	// A bar is a dock, not a window to list. A hidden window still is one.
	const tree = {type: 'root', nodes: [{type: 'dockarea', nodes: [{id: 1, window: 9, name: 'bar'}]}, {type: 'workspace', name: '__i3_scratch', floating_nodes: [{type: 'floating_con', nodes: [{id: 2, window: 8, name: 'Notes', window_type: 'normal'}]}]}]}
	assert.deepEqual(python('modc-mode', '[[w["id"], w["workspace"], w["floating"]] for w in m.windows(json.loads(sys.argv[2]))]', JSON.stringify(tree)), [[2, '__i3_scratch', true]])
})
