import adapter from '@sveltejs/adapter-vercel'
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'
import { preprocessMeltUI } from '@melt-ui/pp'
import sequence from 'svelte-sequential-preprocessor'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const path = fileURLToPath(new URL('package.json', import.meta.url))
const pkg = JSON.parse(readFileSync(path, 'utf8'))

/** @type {import('@sveltejs/kit').Config} */
const config = {
	preprocess: sequence([vitePreprocess(), preprocessMeltUI()]),
	kit: {
		adapter: adapter({ runtime: 'nodejs24.x' }),
		// Target the icon exports directly so the dev server doesn't load thousands of
		// components through Tabler's top-level namespace exports on every refresh.
		alias: {
			'@tabler/icons-svelte': fileURLToPath(
				new URL('./icons/index', import.meta.resolve('@tabler/icons-svelte'))
			)
		},
		version: { name: pkg.version }
	}
}

export default config
