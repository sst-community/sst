// App code: runs after the instrumentation.
const g = globalThis as any;
g.__order ??= [];
g.__order.push('hooks');
