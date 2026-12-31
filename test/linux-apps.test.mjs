import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'

import {createLinuxApps, createTranscript, questionIn} from '../omarchyd/linux-apps.mjs'

const until = async (fn, ms = 8000) => {
	const end = Date.now() + ms
	for (;;) {
		const v = await fn()
		if (v) return v
		if (Date.now() > end) throw new Error('waited too long')
		await wait(25)
	}
}

test('the log: colours go, a progress line replaces itself, and cut sequences are put together', () => {
	const t = createTranscript(3)
	t.write('\u001b[1mone\u001b[0m\r\n 10%\r 55')
	t.write('%\r100%\r\n\u001b[3')
	t.write('2mgreen\u001b]9;4;1;5\u0007!\u001b[0m')
	assert.equal(t.text(), 'one\n100%\ngreen!')
	t.write('\na\nb')
	assert.equal(t.text(), 'green!\na\nb')
})

test('questions: only what really asks', () => {
	assert.deepEqual(questionIn('[sudo] password for casey: '), {kind: 'password', text: 'Password'})
	assert.deepEqual(questionIn(':: Proceed with installation? [Y/n] '), {kind: 'yesno', text: 'Proceed with installation?', usual: 'yes'})
	assert.deepEqual(questionIn('Install spotify? [y/N] '), {kind: 'yesno', text: 'Install spotify?', usual: 'no'})
	assert.deepEqual(questionIn('Proceed with these changes to the user installation? [Y/n]: '), {kind: 'yesno', text: 'Proceed with these changes to the user installation?', usual: 'yes'})
	assert.deepEqual(questionIn('Enter a number (default=1): '), {kind: 'text', text: 'Enter a number (default=1)'})
	for (const line of ['', 'downloading...', ':: Proceed with installation? [Y/n] y', 'error: password:x', 'Total Installed Size:  1.00 MiB']) assert.equal(questionIn(line), null, line)
})

// A stand-in for modc-get that asks the way sudo and pacman do, with the answer to the password hidden.
const FAKE = `import getpass, json, os, sys, time
if "--json" in sys.argv:
    print(json.dumps({"apps": [{"store": "arch", "id": "gimp", "name": "gimp", "about": sys.argv[-1]}], "silent": []})); sys.exit()
os.system("stty -echo"); sys.stdout.write("[sudo] password for casey: "); sys.stdout.flush()
got = sys.stdin.readline().rstrip("\\n"); os.system("stty echo"); print()
open(os.environ["SEEN"], "a").write(json.dumps(got) + "\\n")
if got != "right": print("Sorry, try again."); sys.exit(1)
answer = input(":: Proceed with installation? [Y/n] ")
if answer != "y": print("Nothing was changed"); sys.exit(1)
print("installing " + " ".join(sys.argv[1:])); time.sleep(0.4)
`

test('an install: it asks, the password is never in the log, and it goes on without anyone watching', {skip: spawnSync('script', ['--version']).status !== 0 && 'script is needed'}, async (t) => {
	const dir = await mkdtemp(join(os.tmpdir(), 'modc-linux-apps-'))
	t.after(() => rm(dir, {recursive: true, force: true}))
	const tool = join(dir, 'modc-get')
	await writeFile(tool, FAKE)
	await chmod(tool, 0o755)
	process.env.SEEN = join(dir, 'seen')
	const apps = createLinuxApps({up: {}, tool, python: 'python3'})
	delete process.env.SEEN

	assert.equal((await apps.search({q: 'g'})).apps.length, 0)
	assert.equal((await apps.search({q: ' --root=/x gimp '})).apps[0].about, '--root=/x gimp')
	assert.equal(apps.job(), null)
	for (const bad of [{store: 'arch', id: '--config'}, {store: 'arch', id: 'a b'}, {store: 'aur', id: 'x;y'}, {store: 'download', id: 'http://a.b/c'}, {store: 'nope', id: 'x'}, {action: 'remove', store: 'download', id: 'https://a.b/c.AppImage'}]) {
		await assert.rejects(apps.start(bad), /can’t be found/)
	}

	await apps.start({action: 'install', store: 'arch', id: 'gimp', name: 'GIMP'})
	await assert.rejects(apps.start({store: 'arch', id: 'vlc'}), /GIMP isn’t finished yet/)
	const first = await until(() => apps.job().question && apps.job())
	assert.equal(first.question.kind, 'password')
	assert.throws(() => apps.answer({asked: first.asked - 1, answer: 'right'}), /over/)
	assert.throws(() => apps.answer({asked: first.asked, answer: 'right\nrm'}), /can’t be typed/)
	apps.answer({asked: first.asked, answer: 'right'})
	assert.throws(() => apps.answer({asked: first.asked, answer: 'right'}), /over/)
	const second = await until(() => apps.job().question && apps.job())
	assert.deepEqual([second.question.kind, second.asked], ['yesno', first.asked + 1])
	assert.throws(() => apps.answer({asked: first.asked, answer: 'right'}), /over/)
	apps.answer({asked: second.asked, answer: true})
	assert.throws(() => apps.stop(), /could break it/)
	const end = await until(() => apps.job().state !== 'running' && apps.job())
	assert.equal(end.state, 'done')
	assert.match(end.output, /installing --install arch gimp/)
	assert.doesNotMatch(JSON.stringify(end), /right/)
	assert.equal(await readFile(join(dir, 'seen'), 'utf8'), '"right"\n')

	await apps.start({action: 'remove', store: 'flathub', id: 'org.gimp.GIMP'})
	const again = await until(() => apps.job().question && apps.job())
	apps.answer({asked: again.asked, answer: 'wrong'})
	assert.equal((await until(() => apps.job().state !== 'running' && apps.job())).state, 'failed')

	await apps.start({store: 'arch', id: 'gimp'})
	await until(() => apps.job().question)
	apps.stop()
	assert.equal((await until(() => apps.job().state !== 'running' && apps.job())).state, 'failed')

	const patient = createLinuxApps({up: {}, tool, python: 'python3', unansweredMs: 150})
	await patient.start({store: 'arch', id: 'gimp'})
	assert.equal((await until(() => patient.job().state !== 'running' && patient.job())).state, 'failed')
})

test('it is only for Up Linux', async () => {
	const apps = createLinuxApps({up: null})
	await assert.rejects(apps.search({q: 'gimp'}), /Up Linux only/)
	await assert.rejects(apps.start({store: 'arch', id: 'gimp'}), /Up Linux only/)
})
