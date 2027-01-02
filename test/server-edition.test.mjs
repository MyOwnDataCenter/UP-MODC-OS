import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {isHeadless} from '../omarchyd/up-desktop.mjs'

const root = join(fileURLToPath(import.meta.url), '..', '..')
const temp = () => mkdtemp(join(os.tmpdir(), 'modc-server-edition-'))

test('a server is known by the note its installer leaves', async () => {
	const dir = await temp()
	try {
		const edition = join(dir, 'edition')
		assert.equal(await isHeadless({edition}), false)
		await writeFile(edition, 'server\n')
		assert.equal(await isHeadless({edition}), true)
		await writeFile(edition, 'desktop\n')
		assert.equal(await isHeadless({edition}), false)
		assert.equal(await isHeadless({edition: null}), false)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('the installer brings nothing of a desktop to a server, and everything to Up’s desktop', async () => {
	const dir = await temp()
	try {
		const edition = join(dir, 'edition')
		const script = await readFile(join(root, 'install.sh'), 'utf8')
		const block = script.slice(script.indexOf('UP_UPDATE='), script.indexOf('# Up\'s own updater'))
		const packages = (up, text) => spawnSync('bash', ['-c', `set -eu\n${block}\necho "[$screen_pkg][$app_pkgs]"`], {env: {PATH: '/usr/bin:/bin', UP_ROOT: up, MODC_EDITION_FILE: text}, encoding: 'utf8'}).stdout.trim()
		await writeFile(edition, 'server\n')
		assert.equal(packages(join(dir, 'none'), edition), '[][]')
		assert.equal(packages(join(dir, 'none'), join(dir, 'missing')), '[wayvnc][]')
		await mkdir(join(dir, 'up', 'bin'), {recursive: true})
		await writeFile(join(dir, 'up', 'bin', 'up-update'), '')
		assert.match(packages(join(dir, 'up'), edition), /^\[x11vnc\]\[python-gobject /)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('the server’s screen: setup first, then the address and the name, never a password', async () => {
	const dir = await temp()
	try {
		const bin = join(dir, 'bin')
		await mkdir(bin)
		const ip = async (out) => {
			await writeFile(join(bin, 'ip'), `#!/bin/sh\n${out}\n`)
			await chmod(join(bin, 'ip'), 0o755)
		}
		const me = os.userInfo().username
		await writeFile(join(dir, 'user'), `${me}\n`)
		const screen = async (state) => {
			await writeFile(join(dir, 'state'), `${state}\n`)
			const r = spawnSync('bash', [join(root, 'iso/target/server/console'), '--once'], {env: {PATH: `${bin}:/usr/bin:/bin`, UP_SERVER_VAR: dir}, encoding: 'utf8'})
			assert.equal(r.stderr, '')
			return r.stdout.replace(/\u001b\[[\d;]*m/g, '')
		}
		await ip('echo "1.1.1.1 via 192.168.1.1 dev eth0 src 192.168.1.20 uid 0"')
		assert.match(await screen('working'), /Setting up My Own Data Center/)
		assert.doesNotMatch(await screen('waiting'), /http:/)
		const ready = await screen('ready')
		assert.match(ready, /http:\/\/192\.168\.1\.20:7780\n/)
		assert.match(ready, new RegExp(`User name:  ${me}\\n`))
		assert.match(ready, /Password:   the one you chose/)
		assert.match(await screen('failed'), /first-start --terminal/)
		// A virtual machine that has the address of the computer it runs on.
		await ip('case "$*" in *default*) echo "default via 127.0.0.2 dev eth0 proto dhcp";; *neigh*) echo "127.0.0.2 dev eth0 lladdr 9a:55:9a:55:9a:55 REACHABLE";; *) echo "1.1.1.1 via 127.0.0.2 dev eth0 src 192.168.1.20 uid 0";; esac')
		const shared = await screen('ready')
		assert.match(shared, /192\.168\.1\.20 is the computer it runs on/)
		assert.doesNotMatch(shared, /http:/)
		await ip('exit 2')
		assert.match(await screen('ready'), /No network yet/)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
