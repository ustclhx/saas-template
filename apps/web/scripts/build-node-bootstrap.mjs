import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { localDemoUrl, webOutput } from './local-demo-build.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = webOutput('node')
const demoUrl = localDemoUrl()
const version =
  process.env.APP_VERSION ??
  execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
if (!/^[a-f0-9]{40}$/.test(version)) throw new Error('APP_VERSION must be a full git SHA')
const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/node/bootstrap.ts'],
  outfile: `${output}/server/index.mjs`,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.12',
  external: ['@sentry/node'],
  sourcemap: 'external',
  metafile: true,
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __LOCAL_DEMO__: JSON.stringify(demoUrl ?? false),
  },
})
if (JSON.stringify(result.metafile).includes('@sentry/cloudflare'))
  throw new Error('Cloudflare SDK in Node bootstrap')

await writeFile(
  `${root}/${output}/node-build.json`,
  `${JSON.stringify({ release: version, dist: 'web-node', ...(demoUrl && { localDemo: true }), inputs: Object.keys(result.metafile.inputs) }, null, 2)}\n`,
)
