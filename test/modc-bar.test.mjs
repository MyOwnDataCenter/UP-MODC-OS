import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const root = join(fileURLToPath(import.meta.url), '..', '..')
const python = (code) => {
	const r = spawnSync('python3', ['-B', '-c', `import json\nfrom importlib.machinery import SourceFileLoader\nb = SourceFileLoader('bar', '${join(root, 'bin/modc-bar')}').load_module()\n${code}`], {encoding: 'utf8'})
	assert.equal(r.status, 0, r.stderr)
	return JSON.parse(r.stdout)
}

test('the bar says what the server does, as long as there is room', () => {
	const out = python(`
print(json.dumps([b.status(True, [], False), b.status(True, ['active', 'active'], False), b.status(False, ['inactive', 'failed'], False),
  b.status(False, ['activating', 'inactive'], False), b.status(False, [], True), b.labels('running', '192.168.1.5', 7780), b.labels('running', '', 7780), b.labels('off', '192.168.1.5', 7780)]))`)
	assert.deepEqual(out, ['running', 'running', 'off', 'starting', 'setup', ['MODC 192.168.1.5:7780', '192.168.1.5:7780', 'MODC'], ['MODC no network', 'MODC'], ['MODC off']])
})

test('it finds the free part of the bar, and counts its own place as free', () => {
	const out = python(`
W, H = 100, 32
def bar(*drawn):
    p = bytearray([30, 30, 46] * W * H)
    for left, right in drawn:
        for y in range(8, 24):
            for x in range(left, right):
                if (x + y) % 2: p[(y * W + x) * 3] = 250
    return bytes(p)
# A workspace that is marked is one even block of another color.
marked = bytearray(bar((0, 5), (80, 100)))
for y in range(H):
    for x in range(10, 30): marked[(y * W + x) * 3] = 200
print(json.dumps([b.free_space(bar((0, 20), (70, 100)), W, H, W * 3, 3), b.free_space(bar((0, 20), (40, 60), (70, 100)), W, H, W * 3, 3, (40, 60)), b.free_space(bytes(marked), W, H, W * 3, 3), b.free_space(bar((0, 100)), W, H, W * 3, 3)]))`)
	assert.deepEqual(out.slice(0, 2), [[20, 70], [20, 70]])
	assert.deepEqual(out[2], [30, 80])
	assert.ok(out[3][1] - out[3][0] < 2)
})

test('modc widget on puts it in Up’s own overrides, and off takes it away', async () => {
	const home = await mkdtemp(join(os.tmpdir(), 'modc-bar-'))
	try {
		const up = join(home, 'up')
		await mkdir(join(up, 'bin'), {recursive: true})
		await writeFile(join(up, 'bin', 'up-update'), '')
		const env = {PATH: '/usr/bin:/bin', HOME: home, UP_ROOT: up, XDG_RUNTIME_DIR: home}
		const run = (mode) => spawnSync('bash', [join(root, 'bin/modc'), 'widget', mode], {env, encoding: 'utf8'})
		const conf = join(home, '.config/up/overrides/modc-bar.conf')
		const on = run('on')
		assert.equal(on.status, 0, on.stderr)
		assert.match(await readFile(conf, 'utf8'), new RegExp(`\\nexec --no-startup-id ${home}/.local/share/omarchy-server/app/bin/modc-bar\\n$`))
		assert.equal(run('off').status, 0)
		assert.equal(existsSync(conf), false)
	} finally {
		await rm(home, {recursive: true, force: true})
	}
})

test('with the address of the computer it runs on, it says so instead of showing it', () => {
	const out = python(`
class R:
    def __init__(self, s): self.stdout = s
def ip(mac): return lambda args, **k: R(json.dumps([{'gateway': '192.168.1.1'}]) if 'route' in args else json.dumps([{'dst': '192.168.1.1', 'lladdr': mac}]))
def refuse(*a): raise OSError()
class C:
    def close(self): pass
print(json.dumps([b.borrowed(ip('9a:55:9a:55:9a:55'), refuse), b.borrowed(ip('44:d9:e7:00:00:01'), lambda *a: C()), b.borrowed(ip('44:d9:e7:00:00:01'), refuse), b.borrowed(lambda *a, **k: R(''), refuse), b.labels('running', '192.168.1.5', 7780, True)]))`)
	assert.deepEqual(out.slice(0, 4), [true, true, false, false])
	assert.ok(out[4].every((text) => !text.includes('192')))
})

test('it stays put while there is room, and steps aside for an item that grows', () => {
	const out = python(`
first = b.spot(60, 760, 180)
own = (first, first + 180)
print(json.dumps([own[1] < 760 - b.CLOSE, b.spot(60, 745, 180, own) == first, b.spot(60, 790, 180, own) == first, b.spot(60, own[1] + 2, 180, own) < first, b.spot(60, 900, 180, own) > first, b.spot(60, 200, 130)]))`)
	assert.deepEqual(out, [true, true, true, true, true, 64])
})
