import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { packHostedWeb } from '@nimiplatform/app-tools/web/release'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(repoRoot, 'dist-web')

const archiveEnv = process.env.NIMI_WEB_ARCHIVE?.trim() || ''
const archivePath = archiveEnv ? path.resolve(repoRoot, archiveEnv) : ''

const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'))

function resolvePackageBin(pkgName, binName) {
  const pkgJsonPath = requireFromRoot.resolve(`${pkgName}/package.json`)
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  const rel = typeof pkgJson.bin === 'string' ? pkgJson.bin : pkgJson.bin?.[binName]
  if (!rel) {
    throw new Error(`Unable to resolve "${binName}" CLI entry from ${pkgName}/package.json.`)
  }
  return path.resolve(path.dirname(pkgJsonPath), rel)
}

function runStep(args, env = process.env) {
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

const tscEntry = resolvePackageBin('typescript', 'tsc')
const viteEntry = resolvePackageBin('vite', 'vite')

// Keep sample events fresh for the current month, matching `build` and `build:web`.
runStep([path.join(repoRoot, 'scripts', 'update-sample-events.mjs')])

// Full TypeScript build check before emitting Hosted Web release output.
runStep([tscEntry, '-b'])

// Defer archive packing until after SPA hygiene cleanup and output verification.
const buildEnv = {
  ...process.env,
  NODE_ENV: 'production',
  NIMI_APP_CARRIER: 'web',
  CALINO_ENABLE_SW: 'false',
  VITE_SITE_URL: process.env.VITE_SITE_URL?.trim() || 'https://calino.nimi.xyz',
}
delete buildEnv.NIMI_WEB_ARCHIVE
delete buildEnv.CALINO_BASE_PATH

runStep([viteEntry, 'build', '--mode', 'web-release'], buildEnv)

// Remove static files incompatible with Hosted Web SPA hosting.
const forbiddenPaths = [
  // Theme CSS is imported as raw text by the theme loader and already ships in the bundle.
  'themes',
  '404.html',
  'headless.html',
  'service-worker.js',
  'sw.js',
  '_redirects',
  '__nimi',
]
for (const excludedPath of forbiddenPaths) {
  const fullPath = path.join(outDir, excludedPath)
  if (existsSync(fullPath)) {
    rmSync(fullPath, { recursive: true, force: true })
  }
}

const indexHtmlPath = path.join(outDir, 'index.html')
const manifestPath = path.join(outDir, 'nimi-web-bundle.json')
if (!existsSync(indexHtmlPath)) {
  throw new Error(`Hosted Web release build missing index.html in ${outDir}`)
}
if (!existsSync(manifestPath)) {
  throw new Error(`Hosted Web release build missing nimi-web-bundle.json in ${outDir}`)
}

const indexHtml = readFileSync(indexHtmlPath, 'utf8')
if (indexHtml.includes('__CALINO_CONTENT_SECURITY_POLICY__')) {
  throw new Error('Hosted Web release index.html has unreplaced CSP placeholder.')
}
if (indexHtml.includes('%VITE_SITE_URL%')) {
  throw new Error('Hosted Web release index.html has unreplaced %VITE_SITE_URL% placeholder.')
}

const bundleManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const bundleVersion = bundleManifest.version
if (typeof bundleVersion !== 'string' || !bundleVersion.trim()) {
  throw new Error('nimi-web-bundle.json is missing a valid version.')
}

const requiredPaths = [
  `_releases/${bundleVersion}/assets`,
  `_releases/${bundleVersion}/app-icon.png`,
  'sample-events.ics',
  'sample-contacts.vcf',
  'fonts/caveat.ttf',
  'calino-icon.svg',
]
for (const rel of requiredPaths) {
  if (!existsSync(path.join(outDir, rel))) {
    throw new Error(`Hosted Web release build missing required runtime asset "${rel}" in ${outDir}`)
  }
}

for (const excludedPath of forbiddenPaths) {
  if (existsSync(path.join(outDir, excludedPath))) {
    throw new Error(`Hosted Web release output must not contain "${excludedPath}"`)
  }
}

// Hosted Web serves the SPA directly and permits only external scripts.
// Keep the theme script synchronous at the start of the body, before React paints.
const themePath = `_releases/${bundleVersion}/assets/initial-theme.js`
const theme = indexHtml.match(/<body>\s*<script>([\s\S]*?)<\/script>/)
if (!theme) {
  throw new Error('Missing initial theme script in the Hosted Web entry.')
}
const hostedHtml = indexHtml
  .replace(/<script>\s*\/\/ Single Page Apps for GitHub Pages[\s\S]*?<\/script>/, '')
  .replace(theme[0], `<body>\n    <script src="/${themePath}"></script>`)
writeFileSync(path.join(outDir, themePath), theme[1])
writeFileSync(indexHtmlPath, hostedHtml)

if (archivePath) {
  mkdirSync(path.dirname(archivePath), { recursive: true })
  await packHostedWeb(outDir, archivePath, { root: repoRoot })
}
