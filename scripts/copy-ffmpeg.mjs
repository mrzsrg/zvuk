// Copies the single-thread ffmpeg.wasm core into public/ so it is served
// from our own origin (required for offline PWA work and iOS Safari).
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = resolve(root, 'node_modules/@ffmpeg/core/dist/esm')
const outDir = resolve(root, 'public/ffmpeg')

const files = ['ffmpeg-core.js', 'ffmpeg-core.wasm']
const pkg = JSON.parse(
  await (await import('node:fs/promises')).readFile(resolve(root, 'node_modules/@ffmpeg/core/package.json'), 'utf8'),
)

await mkdir(outDir, { recursive: true })
for (const file of files) {
  const src = resolve(srcDir, file)
  const dest = resolve(outDir, file)
  let needsCopy = true
  try {
    const [a, b] = await Promise.all([stat(src), stat(dest)])
    needsCopy = a.size !== b.size
  } catch {
    needsCopy = true
  }
  if (needsCopy) await copyFile(src, dest)
}

await writeFile(resolve(outDir, 'VERSION.txt'), `@ffmpeg/core ${pkg.version} (single-thread, ESM build)\n`)
console.log(`ffmpeg core ${pkg.version} ready in public/ffmpeg`)
