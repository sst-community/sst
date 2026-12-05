import { read } from '$app/server';
import text from '$lib/assets/read-data.txt?url';
import png from '$lib/assets/read-pixel.png';
import type { RequestHandler } from './$types';

// Both files are larger than Vite's 4 KB inline limit, so they are emitted as
// files and `read` opens them from the function instead of a data: URL.
export const GET: RequestHandler = ({ url }) => read(url.searchParams.get('file') === 'png' ? png : text);
