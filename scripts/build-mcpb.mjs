// Build the AddSign Claude Desktop Extension (.mcpb).
//
// Stages a self-contained bundle: manifest.json (version stamped from
// package.json), the stdio server esbuild-bundled into ONE file (no
// node_modules shipped — the archive stays small), and the brand icon
// rasterized from the SVG. Then packs via @anthropic-ai/mcpb.
//
//   npm install && npm run build:mcpb
//
// Output: ./addsign.mcpb
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import { dirname, join, resolve } from 'path'
import { mkdirSync, rmSync, writeFileSync, readFileSync, statSync } from 'fs'
import { execSync } from 'child_process'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const require = createRequire(join(root, 'package.json'))
const esbuild = require('esbuild')
const sharp = require('sharp')

const staging = join(root, '.mcpb-staging')
const outFile = join(root, 'addsign.mcpb')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
manifest.version = pkg.version

rmSync(staging, { recursive: true, force: true })
mkdirSync(join(staging, 'server'), { recursive: true })

// manifest.tools is STAMPED from src/tools.ts (TOOL_SUMMARIES) so the
// directory display copy can never drift from the real tool list.
await esbuild.build({
  entryPoints: [join(root, 'src', 'tools.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  outfile: join(staging, 'contract.mjs'),
})
// Literal specifier (relative to this script) — staging is ../.mcpb-staging.
const { TOOL_SUMMARIES } = await import('../.mcpb-staging/contract.mjs')
manifest.tools = TOOL_SUMMARIES.map(({ name, description }) => ({ name, description }))
rmSync(join(staging, 'contract.mjs'))

writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2))
// Nearest package.json must say ESM so node runs the bundle's import syntax.
writeFileSync(
  join(staging, 'package.json'),
  JSON.stringify({ name: 'addsign-mcpb', version: pkg.version, type: 'module', private: true }, null, 2)
)

await esbuild.build({
  entryPoints: [join(root, 'src', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  outfile: join(staging, 'server', 'index.js'),
  // CJS deps inside an ESM bundle need a require shim.
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
})

await sharp(join(root, 'assets', 'icon.svg'), { density: 300 })
  .resize(256, 256)
  .png()
  .toFile(join(staging, 'icon.png'))

execSync(`npx --yes @anthropic-ai/mcpb pack "${staging}" "${outFile}"`, {
  cwd: root,
  stdio: 'inherit',
})

const kb = Math.round(statSync(outFile).size / 1024)
console.log(`\naddsign.mcpb v${pkg.version} → ${outFile} (${kb} KB)`)
