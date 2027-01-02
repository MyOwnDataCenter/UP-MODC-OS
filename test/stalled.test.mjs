import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'

import {activity, retryStalled} from '../omarchyd/stalled.mjs'

const quick = {quietMs: 40, checkMs: 5}
const until = (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))))

test('a download nothing arrives for is started again', async () => {
	let runs = 0
	const out = await retryStalled((signal) => (++runs < 3 ? until(signal) : 'done'), {...quick, read: async () => 100})
	assert.equal(out, 'done')
	assert.equal(runs, 3)
})

test('after three tries it says so plainly', async () => {
	let runs = 0
	await assert.rejects(retryStalled((signal) => (runs++, until(signal)), {...quick, read: async () => 100}), /stopped 3 times with nothing arriving/)
	assert.equal(runs, 3)
})

test('a slow download that keeps going is left alone, and so is one that can’t be watched', async () => {
	let bytes = 0
	for (const read of [async () => (bytes += 300_000), async () => null]) {
		let runs = 0
		const out = await retryStalled(async (signal) => (runs++, await Promise.race([wait(200, 'done'), until(signal)])), {...quick, read})
		assert.equal(out, 'done')
		assert.equal(runs, 1)
	}
})

test('a real error is passed on at once', async () => {
	let runs = 0
	await assert.rejects(retryStalled(async () => { runs++; throw new Error('pull access denied') }, {...quick, read: async () => 100}), /access denied/)
	assert.equal(runs, 1)
})

test('received and written bytes are counted, without this computer talking to itself', async () => {
	const proc = await mkdtemp(join(os.tmpdir(), 'modc-stalled-'))
	try {
		await mkdir(join(proc, 'net'))
		await writeFile(join(proc, 'net', 'dev'), 'Inter-|   Receive\n face |bytes\n    lo: 9999 1 0\n  eth0: 1000 1 0\n')
		await writeFile(join(proc, 'diskstats'), ' 254 0 vda 1 2 3 4 5 6 10 8 0 0 0\n 7 0 loop0 1 2 3 4 5 6 99 8 0 0 0\n')
		assert.equal(await activity({proc}), 1000 + 10 * 512)
		assert.equal(await activity({proc: join(proc, 'none')}), null)
	} finally {
		await rm(proc, {recursive: true, force: true})
	}
})
