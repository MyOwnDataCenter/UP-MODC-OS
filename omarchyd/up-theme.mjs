import {readFile, readdir, realpath} from 'node:fs/promises'
import {basename, extname, join} from 'node:path'

import {IMAGE_TYPES, imageId, parseThemeColors, sendImage, themeLabel} from './omarchy-theme.mjs'
import {UP_ROOT, runInUpSession} from './up-desktop.mjs'

const SLUG = /^[a-z0-9_][a-z0-9._+-]{0,80}$/
const refuse = (message, code) => Object.assign(new Error(message), {code})

// Up's themes, answering the same questions as createOmarchyTheme. One .toml per theme in
// configs/themes, pictures in configs/backgrounds/<family>/{dark,light}, and the choices in
// ~/.config/up-theme and ~/.config/up-background.
export function createUpTheme({home, root = UP_ROOT, run = null}) {
	const THEMES = join(root, 'configs', 'themes')
	const PICTURES = join(root, 'configs', 'backgrounds')
	const command = run ?? ((name, args) => runInUpSession(join(root, 'bin', name), args, {root, home}))
	const jobs = new Map()
	let index = new Map()
	let queue = Promise.resolve()

	const saved = async (name) => (await readFile(join(home, '.config', name), 'utf8').catch(() => '')).trim() || null
	const currentName = () => saved('up-theme')
	const currentBackground = async () => {
		const path = await saved('up-background')
		return path ? realpath(path).catch(() => null) : null
	}
	const slugs = async () =>
		(await readdir(THEMES).catch(() => []))
			.filter((file) => file.endsWith('.toml'))
			.map((file) => file.slice(0, -5))
			.filter((slug) => SLUG.test(slug))
			.sort()
	const themeFile = (slug) => readFile(join(THEMES, `${slug}.toml`), 'utf8').catch(() => null)
	const pictures = async (slug) => {
		const light = slug.endsWith('-light')
		const dir = join(PICTURES, light ? slug.slice(0, -6) : slug, light ? 'light' : 'dark')
		return (await readdir(dir).catch(() => []))
			.filter((file) => IMAGE_TYPES[extname(file).toLowerCase()])
			.sort()
			.map((file) => join(dir, file))
	}

	async function list() {
		const current = await currentName()
		const background = await currentBackground()
		const next = new Map()
		const groups = []
		for (const slug of await slugs()) {
			const items = []
			for (const path of await pictures(slug)) {
				const real = await realpath(path).catch(() => null)
				if (!real) continue
				const id = imageId(real)
				next.set(id, real)
				items.push({id, name: basename(real, extname(real))})
			}
			if (items.length) groups.push({theme: slug, label: themeLabel(slug), items})
		}
		groups.sort((a, b) => Number(b.theme === current) - Number(a.theme === current))
		if (background && IMAGE_TYPES[extname(background).toLowerCase()]) next.set(imageId(background), background)
		index = next
		return {theme: current, label: current ? themeLabel(current) : null, current: background ? imageId(background) : null, colors: await colors(), groups}
	}
	async function backgrounds(input = {}) {
		const all = await list()
		const theme = String(input?.theme ?? '').trim()
		return theme && SLUG.test(theme) ? {...all, groups: all.groups.filter((group) => group.theme === theme)} : all
	}
	async function colors() {
		const slug = await currentName()
		const text = slug && SLUG.test(slug) ? await themeFile(slug) : null
		return text ? parseThemeColors(text) : null
	}
	async function themes() {
		const current = await currentName()
		const installed = []
		for (const slug of await slugs()) {
			const text = await themeFile(slug)
			installed.push({slug, name: themeLabel(slug), user: false, current: slug === current, colors: text ? parseThemeColors(text) : null, preview: (await pictures(slug)).length > 0, ...(jobs.has(slug) ? {job: jobs.get(slug)} : {})})
		}
		return {available: true, system: 'up', current, installed, more: [], community: []}
	}

	const next = (job) => {
		const work = queue.then(job)
		queue = work.catch(() => {})
		return work
	}
	const inTurn = (name, args) => next(() => command(name, args))
	const track = (key, work) => {
		jobs.set(key, {state: 'switching'})
		work.then(
			() => jobs.delete(key),
			(error) => {
				jobs.set(key, {state: 'error', error: error.message})
				setTimeout(() => jobs.get(key)?.state === 'error' && jobs.delete(key), 5 * 60_000).unref()
			},
		)
	}
	// Until someone picks a wallpaper Up saves none, and shows the first one it finds for the theme.
	const firstPicture = async () => String((await command('up-select-desktop-image', ['--list']).catch(() => '')) ?? '').split('\n')[0].trim() || null
	// A theme with colours only keeps the wallpaper that is there. Up's command always sets one.
	const switchTo = (slug) =>
		next(async () => {
			const keep = (await pictures(slug)).length ? null : ((await currentBackground()) ?? (await firstPicture()))
			await command('up-switch-theme', ['--theme', slug])
			if (keep) await command('up-select-desktop-image', ['--image', keep])
		})
	async function setTheme(slug) {
		if (!(await slugs()).includes(String(slug))) throw refuse('That theme isn’t installed', 'NOT_FOUND')
		if (jobs.get(slug)?.state === 'switching') return true
		track(slug, switchTo(slug))
		return true
	}
	async function setBackground(id, theme) {
		const key = String(id ?? '')
		if (!index.has(key)) await list()
		const path = index.get(key)
		if (!path) throw refuse('That background isn’t here', 'NOT_FOUND')
		const slug = String(theme ?? '').trim()
		if (slug && slug !== (await currentName())) await setTheme(slug)
		await inTurn('up-select-desktop-image', ['--image', path])
		return true
	}
	const onlyUp = async () => {
		throw refuse('Up Linux brings its own themes, so none can be added or removed here.', 'PRECONDITION_FAILED')
	}

	return {
		list,
		backgrounds,
		colors,
		themes,
		setTheme,
		setBackground,
		currentBackground,
		installTheme: onlyUp,
		removeTheme: onlyUp,
		// None of Omarchy's commands are here. Its plugins and Tiny ask, and stay out of the way.
		findCommand: async () => null,
		runCommand: onlyUp,
		serve: async (id, res) => {
			if (id === 'current') return sendImage(await currentBackground(), res, 'no-cache')
			if (!index.has(id)) await list()
			return sendImage(index.get(id) ?? null, res, 'public, max-age=86400')
		},
		servePreview: async (slug, res) => sendImage((await slugs()).includes(String(slug)) ? (await pictures(slug))[0] : null, res, 'public, max-age=3600'),
	}
}
