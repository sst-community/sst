import { defineSuite } from './suite.mjs';

defineSuite({
	name: 'SvelteKit 3',
	fixtureDir: 'fixture-kit3',
	configFile: 'vite.config.ts',
	manifestFields: /app_dir: "_app",\s+app_path: "_app"/,
	polyfills: false
});
