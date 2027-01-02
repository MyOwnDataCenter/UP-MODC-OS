// A download whose connection went quiet never ends by itself: the registry neither answers nor hangs up, and
// the app shows "installing" until the time limit. So while one runs, what this computer receives and writes is
// read now and then. A minute with next to nothing of either means it is stuck, and it is started again.
// Layers that already arrived are kept, so a new try goes on from there.
import {readFile} from 'node:fs/promises'

const QUIET_BYTES = 256 * 1024
const SECTOR = 512

// Bytes received plus bytes written to disk since the computer started, or null where that can't be read.
export async function activity({proc = '/proc'} = {}) {
	try {
		const [net, disks] = await Promise.all([readFile(`${proc}/net/dev`, 'utf8'), readFile(`${proc}/diskstats`, 'utf8')])
		let bytes = 0
		for (const line of net.split('\n')) {
			const m = /^\s*([^:\s]+):\s*(\d+)/.exec(line)
			if (m && m[1] !== 'lo') bytes += Number(m[2])
		}
		for (const line of disks.split('\n')) {
			const f = line.trim().split(/\s+/)
			if (f.length > 9 && !/^(loop|ram|zram)/.test(f[2])) bytes += Number(f[9]) * SECTOR
		}
		return Number.isFinite(bytes) ? bytes : null
	} catch {
		return null
	}
}

export async function retryStalled(work, {tries = 3, quietMs = 60_000, checkMs = 10_000, quietBytes = QUIET_BYTES, read = activity} = {}) {
	for (let attempt = 1; ; attempt++) {
		const stop = new AbortController()
		let stuck = false
		let from = await read()
		let since = Date.now()
		const timer = setInterval(async () => {
			const now = await read()
			if (now === null || from === null || now < from || now - from >= quietBytes) {
				from = now
				since = Date.now()
			} else if (Date.now() - since >= quietMs) {
				stuck = true
				stop.abort()
			}
		}, checkMs)
		timer.unref?.()
		try {
			return await work(stop.signal)
		} catch (e) {
			if (!stuck) throw e
			if (attempt >= tries) throw new Error(`The download stopped ${tries} times with nothing arriving. Check the internet connection and try again.`)
		} finally {
			clearInterval(timer)
		}
	}
}
