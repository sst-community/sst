# svelte-kit-sst

## 3.2.0

- `read` from `$app/server` works. The adapter copies the files server code can open into the build, and `sst.aws.SvelteKit` puts them in the server function. It used to fail the build. It needs the `sst` CLI 4.28.0 or later; with an older CLI the build passes, but a route that calls `read` fails with `ENOENT`. See the README.
- `src/instrumentation.server.ts` is supported. It runs before the rest of the server code, so it can set up OpenTelemetry, and SvelteKit's own spans work with tracing on. The server function is bundled into one file, which limits what instrumentations can patch; see the README. With 3.1.0 the build failed when the file existed.

## 3.1.0

- Add a `streaming` option. With `adapter({ streaming: true })`, the function streams its responses, so the promises a `load` function returns without awaiting reach the browser as they resolve. `sst.aws.SvelteKit` sets up the function URL for streaming when the option is on. The option needs an `sst` CLI from the release that ships 3.1.0 or later; with an older CLI it is ignored without a message. Carries [anomalyco/sst#6674](https://github.com/anomalyco/sst/pull/6674).

## 3.0.1

- `getClientAddress()` returns the visitor's IP address behind CloudFront, read from `CloudFront-Viewer-Address`. It used to return CloudFront's own address. It's only trustworthy when requests come through CloudFront; see the README.

## 3.0.0

The first release as `@sst-community/svelte-kit-sst`, from the sst-community fork.

- Works with SvelteKit 3 as well as 2. On SvelteKit 3 the server is built with `builder.generateServerInstance`; SvelteKit 2 behaves as before, Node polyfills included.
- A route that uses `read` from `$app/server` fails the build with a clear message, since client assets are served from S3 and aren't in the function.
- Install it as `svelte-kit-sst@npm:@sst-community/svelte-kit-sst`, so `import adapter from "svelte-kit-sst"` keeps working.

## 2.44.0

## 2.43.8

## 2.43.7

## 2.43.6

### Patch Changes

- [`a68ca8416`](https://github.com/sst/sst/commit/a68ca84160bc87460e4fb09a4893640ad11daebf) Thanks [@thdxr](https://github.com/thdxr)! - switch to v2 tag

## 2.43.5

## 2.43.4

## 2.43.3

## 2.43.2

## 2.43.1

## 2.43.0

## 2.42.0

## 2.41.5

## 2.41.4

## 2.41.3

## 2.41.2

## 2.41.1

## 2.41.0

## 2.40.8

## 2.40.7

## 2.40.6

## 2.40.5

## 2.40.4

## 2.40.3

## 2.40.2

## 2.40.1

## 2.40.0

## 2.39.13

## 2.39.12

## 2.39.11

## 2.39.10

## 2.39.9

## 2.39.8

## 2.39.7

## 2.39.6

## 2.39.5

## 2.39.4

## 2.39.3

## 2.39.2

## 2.39.1

## 2.39.0

## 2.38.7

## 2.38.6

## 2.38.5

## 2.38.4

## 2.38.3

## 2.38.2

## 2.38.1

## 2.38.0

## 2.37.2

## 2.37.1

## 2.37.0

## 2.36.8

## 2.36.7

## 2.36.6

## 2.36.5

## 2.36.4

## 2.36.3

## 2.36.2

## 2.36.1

## 2.36.0

## 2.35.1

## 2.35.0

## 2.34.7

## 2.34.6

## 2.34.5

## 2.34.4

## 2.34.3

## 2.34.2

## 2.34.1

## 2.34.0

## 2.33.4

## 2.33.3

## 2.33.2

## 2.33.1

## 2.33.0

## 2.32.3

## 2.32.2

## 2.32.1

## 2.32.0

## 2.31.0

## 2.30.4

## 2.30.3

## 2.30.2

## 2.30.1

## 2.30.0

## 2.29.2

## 2.29.1

## 2.29.0

## 2.28.6

## 2.28.5

## 2.28.4

## 2.28.3

## 2.28.2

## 2.28.1

## 2.28.0

## 2.27.0

## 2.26.11

## 2.26.10

## 2.26.9

## 2.26.8

## 2.26.7

## 2.26.6

## 2.26.5

## 2.26.4

## 2.26.3

## 2.26.2

## 2.26.1

## 2.26.0

## 2.25.7

## 2.25.6

## 2.25.5

## 2.25.4

## 2.25.3

## 2.25.2

## 2.25.1

## 2.25.0

## 2.24.28

## 2.24.27

## 2.24.26

## 2.24.25

## 2.24.24

## 2.24.23

## 2.24.22

## 2.24.21

## 2.24.20

## 2.24.19

## 2.24.18

## 2.24.17

## 2.24.16

## 2.24.15

## 2.24.14

## 2.24.13

## 2.24.12

## 2.24.11

## 2.24.10

## 2.24.9

## 2.24.8

## 2.24.7

## 2.24.6

## 2.24.5

## 2.24.4

## 2.24.3

## 2.24.2

## 2.24.1

## 2.24.0

### Patch Changes

- [#3201](https://github.com/sst/sst/pull/3201) [`f5a7d5609`](https://github.com/sst/sst/commit/f5a7d560930434b48d1970c7eddf3c5044caae58) Thanks [@jayair](https://github.com/jayair)! - Update serverless-stack to sst

## 2.23.15

## 2.23.14

## 2.23.13

## 2.23.12

## 2.23.11

## 2.23.10

## 2.23.9

## 2.23.8

## 2.23.7

## 2.23.6

## 2.23.5

## 2.23.4

## 2.23.3

## 2.23.2

## 2.23.1

## 2.23.0

## 2.22.11

## 2.22.10

## 2.22.9

## 2.22.8

## 2.22.7

## 2.22.6

## 2.22.5

## 2.22.4

## 2.22.3

## 2.22.2

## 2.22.1

## 2.22.0

## 2.21.8

## 2.21.7

## 2.21.6

## 2.21.5

## 2.21.4

## 2.21.3

## 2.21.2

## 2.21.1

## 2.21.0

## 2.20.1

## 2.20.0

## 2.19.2

## 2.19.1

## 2.19.0

## 2.18.4

## 2.18.3

## 2.18.2

## 2.18.1

## 2.18.0

## 2.17.8

## 2.17.7

## 2.17.6

## 2.17.5

## 2.17.4

## 2.17.3

## 2.17.2

## 2.17.1

## 2.17.0

## 2.16.4

## 2.16.3

## 2.16.2

## 2.16.1

## 2.16.0

## 2.15.0

## 2.14.0

## 2.13.9

## 2.13.8

## 2.13.7

## 2.13.6

## 2.13.5

## 2.13.4

## 2.13.3

## 2.13.2

## 2.13.1

## 2.13.0

## 2.12.2

## 2.12.1

## 2.12.0

## 2.11.18

## 2.11.17

## 2.11.16

## 2.11.15

## 2.11.14

## 2.11.13

## 2.11.12

## 2.11.11

## 2.11.10

## 2.11.9

## 2.11.8

## 2.11.7

## 2.11.6

## 2.11.5

## 2.11.4

## 2.11.3

## 2.11.2

## 2.11.1

## 2.11.0

## 2.10.4

## 2.10.3

## 2.10.2

## 2.10.1

## 2.10.0

## 2.9.0

## 2.8.29

## 2.8.28

## 2.8.27

## 2.8.26

## 2.8.25

## 2.8.24

## 2.8.23

## 2.8.22

## 2.8.21

## 2.8.20

## 2.8.19

## 2.8.18

### Patch Changes

- [`04f01b75b`](https://github.com/serverless-stack/sst/commit/04f01b75b72dc7310911ac5da8554ebdbf5699f4) Thanks [@fwang](https://github.com/fwang)! - SvelteKitSite: fix response cookies not set

## 2.8.17

## 2.8.16

## 2.8.15

## 2.8.14

## 2.8.13

## 2.8.12

### Patch Changes

- [`c3e5acdc3`](https://github.com/serverless-stack/sst/commit/c3e5acdc3758a1f8b008206323b8dbb45ea704d0) Thanks [@fwang](https://github.com/fwang)! - SvelteKitSite: update adapter output destination

## 2.8.11

## 2.8.10

## 2.8.9

## 2.8.8

## 2.8.7

## 2.8.6

## 2.8.5

## 2.8.4

## 2.8.3

## 2.8.2

## 2.8.1

### Patch Changes

- [`6cd6c2d1e`](https://github.com/serverless-stack/sst/commit/6cd6c2d1eae10979fabdfad6912e61a3c7211e3f) Thanks [@fwang](https://github.com/fwang)! - Add support for SvelteKit

## 2.8.0

### Minor Changes

- [#2824](https://github.com/serverless-stack/sst/pull/2824) [`eebce13c1`](https://github.com/serverless-stack/sst/commit/eebce13c18cb51f2fd6ead53492ed5d8fc375040) Thanks [@fwang](https://github.com/fwang)! - Add support for SvelteKit

## 2.7.2
