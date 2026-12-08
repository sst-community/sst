import http from 'node:http';
import type { PageServerLoad } from './$types';

const g = globalThis as any;
g.__order ??= [];
g.__order.push('route');

// The test serves this address. One request with `fetch` (undici) and one
// with `node:http`, so the test can see which of them made a span.
const get = (url: string) =>
	new Promise<void>((resolve, reject) => {
		http.get(url, (res) => res.resume().on('end', resolve)).on('error', reject);
	});

export const load: PageServerLoad = async ({ url }) => {
	const target = url.searchParams.get('target');
	if (target) {
		await (await globalThis.fetch(`${target}/fetch`)).text();
		await get(`${target}/http`);
	}
	return { order: [...g.__order], env: g.__envInInstrumentation };
};
