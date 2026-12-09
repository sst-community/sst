// Runs before any app code. Records that it ran, and registers a tracer
// provider whose spans the test reads back from `globalThis`.
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { FIXTURE_VALUE } from '$app/env/private';

const g = globalThis as any;
g.__order ??= [];
g.__order.push('instrumentation');
g.__envInInstrumentation = FIXTURE_VALUE;

const exporter = new InMemorySpanExporter();
g.__spans = exporter;
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
registerInstrumentations({
	instrumentations: [new HttpInstrumentation(), new UndiciInstrumentation()]
});
