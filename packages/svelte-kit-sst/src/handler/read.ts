import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

// `read` from '$app/server'. The adapter copies the files it can open into
// `server-assets`, and `sst.aws.SvelteKit` puts that folder in the function
// next to `prerendered`. Both are read from the function's working directory.
export function read(file: string): ReadableStream {
  return Readable.toWeb(
    fs.createReadStream(path.join("server-assets", file))
  ) as ReadableStream;
}
