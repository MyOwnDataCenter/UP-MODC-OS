#!/usr/bin/env node
// Writes themes/up/*.toml: Omarchy's colours in Up Linux's theme format, without its wallpapers.
//   node scripts/omarchy-colors-for-up.mjs PATH_TO_AN_OMARCHY_CHECKOUT
import {existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const omarchy = process.argv[2]
if (!omarchy) throw new Error('Give the path to an Omarchy checkout')
const out = fileURLToPath(new URL('../themes/up/', import.meta.url))
rmSync(out, {recursive: true, force: true})
mkdirSync(out, {recursive: true})

for (const slug of readdirSync(join(omarchy, 'themes')).sort()) {
	// The retro desktops have no plain colour file, only their own artwork and window styles.
	const file = join(omarchy, 'themes', slug, 'colors.toml')
	if (!existsSync(file)) continue
	const c = Object.fromEntries([...readFileSync(file, 'utf8').matchAll(/^(\w+)\s*=\s*"([^"]+)"/gm)].map((m) => [m[1], m[2].toUpperCase()]))
	const light = c.mode === 'LIGHT'
	const name = slug.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')
	const colors = {
		background: c.background, foreground: c.foreground, accent: c.accent, urgent: c.red,
		alternate: c.lighter_background, hover: c.selection, active: c.accent,
		black: light ? c.foreground : c.background, red: c.red, green: c.green, yellow: c.yellow, blue: c.blue, magenta: c.magenta, cyan: c.cyan,
		white: light ? c.dark_foreground : c.foreground,
		bright_black: c.muted, bright_red: c.bright_red, bright_green: c.bright_green, bright_yellow: c.bright_yellow, bright_blue: c.bright_blue,
		bright_magenta: c.bright_magenta, bright_cyan: c.bright_cyan, bright_white: c.bright_foreground ?? c.foreground,
	}
	for (const [key, value] of Object.entries(colors)) if (!/^#[0-9A-F]{6}$/.test(value ?? '')) throw new Error(`${slug}: no colour for ${key} (${value})`)
	const section = (title, values) => `[${title}]\n${Object.entries(values).map(([k, v]) => `${k} = "${v}"`).join('\n')}\n`
	writeFileSync(join(out, `${slug}.toml`), [
		`# ${name}: Omarchy's colours for Up Linux, without its wallpapers. MIT, see LICENSE.\nname = "${name}"\n`,
		section('colors', colors),
		section('i3', {bg: c.background, fg: c.foreground, accent: c.accent, urgent: c.red}),
		section('alacritty', {primary_bg: c.background, primary_fg: c.foreground, cursor: c.accent}),
		section('rofi', {background: c.background, foreground: c.foreground, selected: c.accent, urgent: c.red, alternate: c.lighter_background, hover: c.selection, active: c.accent}),
		section('picom', {shadow: '#000000', shadow_alpha: light ? '0.2' : '0.3'}),
		section('gtk', {theme_name: name.replaceAll(' ', '-')}),
		`# Switched in MODC, the wallpaper stays as it is. Up's own menu always sets one, so it gets one of Up's.\n${section('background', {directory: `../backgrounds/aetherweft/${light ? 'light' : 'dark'}`})}`,
		section('nvim', {colorscheme: 'custom'}),
	].join('\n'))
}
writeFileSync(join(out, 'LICENSE'), readFileSync(join(omarchy, 'LICENSE')))
