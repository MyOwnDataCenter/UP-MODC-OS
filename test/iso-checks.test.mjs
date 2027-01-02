import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (p) => readFile(join(root, p), 'utf8')
const SCRIPTS = ['iso/build.sh', 'iso/live/up-modc-install', 'iso/target/900-modc.sh', 'iso/target/first-start', 'iso/target/welcome']

test('the ISO scripts are valid, and the workflow checks each one', async () => {
	const yml = await read('.github/workflows/iso.yml')
	for (const f of SCRIPTS) {
		execFileSync('bash', ['-n', join(root, f)])
		assert.ok(yml.includes(f), `${f} is not checked in the workflow`)
	}
	assert.match(yml, /bash -n "\$f"/)
})

test('the ISO installs one exact version of Up', async () => {
	assert.match(await read('iso/up.lock'), /^UP_COMMIT=[0-9a-f]{40}$/m)
})

test('the setup service matches the files the install step puts in place', async () => {
	const unit = await read('iso/target/up-modc-setup.service')
	const hook = await read('iso/target/900-modc.sh')
	const first = await read('iso/target/first-start')
	const rule = /^rule=(\S+)$/m.exec(first)[1]
	assert.ok(unit.includes(`rm -f ${rule}`), 'the temporary sudo rule must go even if the setup is killed')
	assert.match(hook, /systemctl enable up-modc-setup\.service/)
	assert.match(first, /systemctl disable up-modc-setup\.service/)
	assert.ok(first.includes('https://github.com/MyOwnDataCenter/UP-MODC-OS.git'))
})

test('in a virtual machine the install adds the QEMU guest agent, and a failure only warns', async () => {
	const hook = await read('iso/target/900-modc.sh')
	assert.match(hook, /if systemd-detect-virt --vm --quiet 2>\/dev\/null; then\n[^\n]*\n\tpacman -S --needed --noconfirm qemu-guest-agent \|\| warn /)
})

test('the account password is never put on a command line', async () => {
	const hook = await read('iso/target/900-modc.sh')
	assert.match(hook, /timeout 20 head -n 1 "\$STATE\/modc-owner" \| as_user node .*create-owner --password-stdin/)
	assert.doesNotMatch(hook, /password=\$\(/)
})

test('create-owner --password-stdin makes the account from the first line, and refuses a short password', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'owner-stdin-'))
	const cli = (args, input = '') => spawnSync(process.execPath, [join(root, 'omarchyd/cli.mjs'), ...args], {input, encoding: 'utf8', timeout: 30_000})
	try {
		const good = join(dir, 'good')
		assert.equal(cli(['create-owner', '--password-stdin', '--name', 'casey', '--data', good], 'long enough\nignored\n').status, 0)
		assert.equal(cli(['has-owner', '--data', good]).stdout.trim(), 'yes')
		const short = join(dir, 'short')
		assert.equal(cli(['create-owner', '--password-stdin', '--name', 'casey', '--data', short], 'short\n').status, 1)
		assert.notEqual(cli(['has-owner', '--data', short]).status, 0)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('install.sh --packages lists what is missing and changes nothing', {skip: process.getuid?.() === 0 && 'the installer does not run as root'}, async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'install-packages-'))
	try {
		const bin = join(dir, 'bin')
		await mkdir(bin)
		const stub = (name, body) => writeFile(join(bin, name), `#!/bin/bash\n${body}\n`, {mode: 0o755})
		await stub('pacman', '[ "$1" = -Qi ] && [ "$2" != podman ] && [ "$2" != samba ]')
		await stub('systemctl', 'exit 0')
		await stub('uname', 'echo x86_64')
		await stub('sudo', `echo "$@" >>${dir}/sudo`)
		const r = spawnSync('bash', [join(root, 'install.sh'), '--packages'], {encoding: 'utf8', detached: true, timeout: 20_000, env: {HOME: dir, PATH: `${bin}:/usr/bin:/bin`}})
		assert.equal(r.status, 0, r.stderr)
		const listed = r.stdout.trim().split('\n')
		assert.ok(listed.includes('podman') && listed.includes('samba'), r.stdout)
		assert.ok(!listed.includes('git'))
		await assert.rejects(readFile(join(dir, 'sudo')))
		await assert.rejects(readFile(join(dir, '.local/share/omarchy-server/app/install.sh')))
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('the ISO hands the password over once, through a pipe, after Up has deleted its own copy', {timeout: 20_000}, async (t) => {
	const {mkdtemp, writeFile, rm, readdir, stat} = await import('node:fs/promises')
	const {spawn, execFileSync} = await import('node:child_process')
	const {tmpdir} = await import('node:os')
	const {join} = await import('node:path')
	const {setTimeout: wait} = await import('node:timers/promises')
	const dir = await mkdtemp(join(tmpdir(), 'modc-handover-'))
	const child = spawn(new URL('../iso/live/hand-over-password', import.meta.url).pathname, [dir], {stdio: 'ignore'})
	t.after(() => (child.kill(), rm(dir, {recursive: true, force: true})))
	await writeFile(join(dir, 'username.answer'), 'casey\n')
	await writeFile(join(dir, 'password_casey.answer'), 'a typo\n')
	await wait(600)
	await writeFile(join(dir, 'password_casey.answer'), ' My pa$$ "word" \n')
	await wait(600)
	assert.deepEqual(await readdir(dir), ['password_casey.answer', 'username.answer'])
	await rm(join(dir, 'password_casey.answer'))
	await wait(600)
	const pipe = await stat(join(dir, 'modc-owner'))
	assert.ok(pipe.isFIFO() && (pipe.mode & 0o777) === 0o600 && pipe.size === 0)
	assert.equal(execFileSync('head', ['-n', '1', join(dir, 'modc-owner')], {encoding: 'utf8', timeout: 5000}), 'My pa$$ "word"\n')
	await wait(500)
	assert.deepEqual(await readdir(dir), ['username.answer'])
})
