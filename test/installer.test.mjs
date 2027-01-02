import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const root = join(fileURLToPath(import.meta.url), '..', '..')
const python = (code, env = {}) => {
	const r = spawnSync('python3', ['-B', '-c', `import json\nfrom importlib.machinery import SourceFileLoader\ni = SourceFileLoader('i', '${join(root, 'iso/live/installer')}').load_module()\n${code}`], {encoding: 'utf8', env: {...process.env, ...env}})
	assert.equal(r.status, 0, r.stderr)
	return JSON.parse(r.stdout)
}

test('a few letters find the place, the likely one first', () => {
	const out = python(`
p = i.load_places('/nonexistent')
print(json.dumps([i.find_places(t, p)[0] for t in ('chi', 'FORT W', 'nashv', 'mumbai', 'geneva')] + [i.find_places('zzz', p), i.find_places('', p)[0][1], len(i.find_places('chica', p)), i.find_places('france', p)[0][0]]))`)
	assert.deepEqual(out, [
		['Chicago, Illinois', 'America/Chicago'], ['Fort Walton Beach, Florida', 'America/Chicago'], ['Nashville, Tennessee', 'America/Chicago'],
		['Mumbai, India', 'Asia/Kolkata'], ['Geneva, Switzerland', 'Europe/Zurich'], [], 'America/New_York', 1, 'Paris, France',
	])
})

test('names and passwords that would not work are refused, with the reason', () => {
	const out = python(`
print(json.dumps([bool(i.name_problem(n, {'daemon'})) for n in ('chris', 'c_2-x', '', 'Chris', '2chris', 'daemon', 'root', 'a b')] + [bool(i.password_problem(a, b)) for a, b in (('longenough', 'longenough'), ('short', 'short'), ('longenough', 'longenougH'), (' longenough', ' longenough'))]))`)
	assert.deepEqual(out, [false, false, true, true, true, true, true, true, false, true, true, true])
})

test('the drive it started from is never offered, and Windows is named', () => {
	const gb = 10 ** 9
	const listing = {blockdevices: [
		{path: '/dev/sda', type: 'disk', size: 64 * gb, tran: 'usb', model: 'USB stick', children: [{path: '/dev/sda1', mountpoints: ['/run/archiso/bootmnt']}]},
		{path: '/dev/sdb', type: 'disk', size: 64 * gb, tran: 'usb', model: 'Installer too'},
		{path: '/dev/sdc', type: 'disk', size: 2000 * gb, tran: 'usb', model: 'Backup'},
		{path: '/dev/nvme0n1', type: 'disk', size: 1000 * gb, tran: 'nvme', model: 'Samsung  SSD ', children: [{path: '/dev/nvme0n1p1', fstype: 'vfat'}, {path: '/dev/nvme0n1p2', fstype: 'ntfs'}]},
		{path: '/dev/vda', type: 'disk', size: 60 * gb},
		{path: '/dev/mmcblk0', type: 'disk', size: 8 * gb},
		{path: '/dev/sr0', type: 'rom', size: 64 * gb},
		{path: '/dev/loop0', type: 'loop', size: 64 * gb},
	]}
	const out = python(`print(json.dumps(i.usable_disks(json.loads('''${JSON.stringify(listing)}'''), {'/dev/sdb'})))`)
	assert.deepEqual(out.map((d) => [d.path, d.name, d.holds]), [['/dev/nvme0n1', 'Samsung SSD, 1 TB', 'Windows'], ['/dev/vda', 'Virtual drive, 60 GB', ''], ['/dev/sdc', 'Backup, 2 TB', '']])
})

test('the answers are the ones Up’s installer reads', () => {
	const out = python(`
a = {"edition": "server", "user": "chris", "password": "a=b c:d$", "zone": ["Chicago, Illinois", "America/Chicago"], "disk": {"path": "/dev/sda", "size": 10**12}, "host": "modc", "encrypt": "", "ssh": True, "keyboard": ["us", "US English"]}
print(json.dumps([i.answers(a, True), i.answers(a, False)]))`)
	for (const line of ['disk=/dev/sda', 'boot_mode=uefi', 'partition_table_type=gpt', 'password=a=b c:d$', 'timezone=America/Chicago', 'username=chris', 'ssh_setup=yes', 'keymap=us']) assert.ok(out[0].split('\n').includes(line), line)
	assert.ok(out[1].includes('boot_mode=bios\npartition_table_type=mbr\n'))
})

test('the bar only goes forward through an install', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'modc-installer-'))
	try {
		const out = python(`
import os
d = '${dir}'
def put(name, text): open(os.path.join(d, name), 'w').write(text)
seen = []
put('progress_total.txt', '30')
for step, percent, status in [('0', '', ''), ('5', '', ''), ('7', '0', ''), ('7', '50', ''), ('7', '100', ''), ('12', '100', ''), ('22', '100', ''), ('30', '100', ''), ('30', '100', 'My Own Data Center: copying'), ('30', '100', 'My Own Data Center: creating your account')]:
    put('progress_current.txt', step); put('percent', percent); put('status.txt', status)
    seen.append(i.progress(d, d)[0])
print(json.dumps(seen))`)
		assert.deepEqual(out, [...out].sort((a, b) => a - b))
		assert.ok(out[0] === 0 && out.at(-1) < 1)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('while installing, packages that are there already need no network', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'modc-fast-'))
	try {
		// A pacman that has "here", and writes down what it is asked.
		const fake = join(dir, 'pacman')
		await writeFile(fake, `#!/bin/bash\nif [ "$1" = -T ]; then shift; for p in "$@"; do [ "$p" = here ] || echo "$p"; done; exit; fi\necho "$*" >>${dir}/asked\n`)
		await chmod(fake, 0o755)
		const script = (await readFile(join(root, 'iso/live/fast/pacman'), 'utf8')).replace('real=/usr/bin/pacman', `real=${fake}`)
		await writeFile(join(dir, 'stand-in'), script)
		const run = (...args) => assert.equal(spawnSync('bash', [join(dir, 'stand-in'), ...args]).status, 0)
		run('-Sy', '--noconfirm')
		run('-Syu', '--noconfirm')
		run('--noprogressbar', '--quiet', '-S', '--noconfirm', '--needed', 'here')
		run('-Q', 'here')
		run('-S', '--noconfirm', '--needed', 'here', 'nvidia-open')
		assert.equal(await readFile(join(dir, 'asked'), 'utf8'), '-Q here\n-Syu --noconfirm --needed --noprogressbar nvidia-open\n')
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
