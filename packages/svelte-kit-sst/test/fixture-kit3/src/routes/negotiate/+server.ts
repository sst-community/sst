import type { RequestHandler } from './$types';

// Answers requests that don't accept HTML; the page answers the rest.
export const GET: RequestHandler = () => Response.json({ from: 'endpoint' });
