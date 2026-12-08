// Builds the instrumentation fixture (SvelteKit 3 with OpenTelemetry), bundles
// each handler as SST does, and checks what runs first and which spans come out.
// Each bundle runs in its own process, as on Lambda.
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from './suite.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(root, 'test', 'fixture-instrumentation');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-kit-sst-instr-'));

function run(cmd, args, cwd, env = {}) {
	const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
	return { ...r, out: `${r.stdout}\n${r.stderr}` };
}

// Loads one bundled handler, serves a local address for the route to call,
// sends one request, and prints the page and the spans the fixture recorded.
const RUNNER = `
import http from 'node:http';
import { Writable } from 'node:stream';
globalThis.awslambda = { streamifyResponse: (fn) => fn, HttpResponseStream: { from: (s) => s } };
const server = http.createServer((_req, res) => res.end('ok')).listen(0, '127.0.0.1');
await new Promise((resolve) => server.on('listening', resolve));
const { handler } = await import(process.argv[2]);
const event = {
	version: '2.0', rawPath: '/trace',
	rawQueryString: 'target=' + encodeURIComponent('http://127.0.0.1:' + server.address().port),
	headers: { host: 'example.test', accept: 'text/html' },
	requestContext: { http: { method: 'GET', sourceIp: '203.0.113.9' } }
};
let body = '';
if (process.argv[3] === 'stream') {
	const out = new Writable({ write: (c, _e, cb) => { body += c; cb(); } });
	const done = new Promise((resolve) => out.on('finish', resolve));
	await handler(event, out, {});
	await done;
} else {
	body = (await handler(event)).body;
}
server.close();
const spans = globalThis.__spans.getFinishedSpans().map((s) => ({
	name: s.name, scope: s.instrumentationScope.name, id: s.spanContext().spanId, parent: s.parentSpanContext?.spanId
}));
console.log(JSON.stringify({ body, spans }));
`;

describe('SvelteKit 3 with instrumentation.server', () => {
	const results = {};

	before(async () => {
		if (!fs.existsSync(path.join(fixture, 'node_modules'))) {
			const i = run('npm', ['ci', '--no-audit', '--no-fund'], fixture);
			assert.equal(i.status, 0, i.out);
		}
		const b = run('npx', ['vite', 'build'], fixture);
		assert.equal(b.status, 0, b.out);
		const dir = path.join(fixture, '.svelte-kit', 'svelte-kit-sst', 'server', 'lambda-handler');
		const runner = path.join(tmp, 'runner.mjs');
		fs.writeFileSync(runner, RUNNER);
		for (const name of ['index', 'stream']) {
			const out = path.join(tmp, `${name}.mjs`);
			await bundle(path.join(dir, `${name}.js`), out);
			const r = run(process.execPath, [runner, out, name], tmp, { FIXTURE_VALUE: 'from-lambda-env' });
			assert.equal(r.status, 0, r.out);
			results[name] = JSON.parse(r.stdout.trim().split('\n').pop());
		}
	});

	for (const name of ['index', 'stream']) {
		describe(`${name}.handler`, () => {
			it('runs the instrumentation before hooks.server and the routes', () => {
				assert.match(results[name].body, /id="order">instrumentation,hooks,route</);
			});

			it("sets SvelteKit's env before the instrumentation runs", () => {
				assert.match(results[name].body, /id="env">from-lambda-env</);
			});

			it("exports SvelteKit's spans, with a span for fetch inside sveltekit.load", () => {
				const s = results[name].spans;
				const byName = Object.fromEntries(s.map((x) => [x.name, x]));
				assert.ok(byName['sveltekit.handle.root'], JSON.stringify(s));
				assert.equal(byName['sveltekit.handle.root'].parent, undefined);
				assert.ok(byName['sveltekit.load'], JSON.stringify(s));
				// `fetch` is undici, which reports through diagnostics_channel, so it
				// is traced even though the app is bundled.
				const fetchSpan = s.find((x) => x.scope === '@opentelemetry/instrumentation-undici');
				assert.ok(fetchSpan, JSON.stringify(s));
				assert.equal(fetchSpan.parent, byName['sveltekit.load'].id);
			});

			it('does not trace node:http imported from ESM (it needs a module hook)', () => {
				// The http instrumentation patches modules as they load, through
				// `node --import` hooks. Lambda doesn't run them, so this stays untraced.
				assert.equal(results[name].spans.some((x) => x.scope === '@opentelemetry/instrumentation-http'), false);
			});
		});
	}
});
