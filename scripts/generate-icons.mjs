// Generates PWA / iOS icons from a single vector source.
// Run with: node scripts/generate-icons.mjs
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(root, 'public/icons')
await mkdir(outDir, { recursive: true })

const bars = [
  [130, 134],
  [290, 262],
  [440, 160],
  [300, 354],
  [520, 240],
  [360, 444],
  [190, 170],
]
const barMarkup = bars
  .map(([h, idx], i) => {
    const x = 232 + i * 84
    const y = 512 - h / 2
    return `<rect x="${x}" y="${y}" width="56" height="${h}" rx="28" fill="url(#bar)"/>`
  })
  .join('\n    ')

const appIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <radialGradient id="bg" cx="50%" cy="32%" r="82%">
      <stop offset="0" stop-color="#1d3829"/>
      <stop offset="0.52" stop-color="#0e1a14"/>
      <stop offset="1" stop-color="#070b09"/>
    </radialGradient>
    <linearGradient id="bar" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#dcff86"/>
      <stop offset="1" stop-color="#8fe89f"/>
    </linearGradient>
    <filter id="soft" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="46"/>
    </filter>
  </defs>
  <rect width="1024" height="1024" fill="url(#bg)"/>
  <circle cx="512" cy="520" r="255" fill="#a9f267" opacity="0.2" filter="url(#soft)"/>
  <circle cx="512" cy="512" r="392" fill="none" stroke="#c8f46b" stroke-opacity="0.07" stroke-width="3"/>
  <g>
    ${barMarkup}
  </g>
</svg>
`

const favicon = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1c3326"/>
      <stop offset="1" stop-color="#080d0a"/>
    </linearGradient>
    <linearGradient id="bar" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#dcff86"/>
      <stop offset="1" stop-color="#8fe89f"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="15" fill="url(#bg)"/>
  <g fill="url(#bar)">
    <rect x="12.5" y="25" width="4.6" height="14" rx="2.3"/>
    <rect x="20" y="19" width="4.6" height="26" rx="2.3"/>
    <rect x="27.5" y="13" width="4.6" height="38" rx="2.3"/>
    <rect x="35" y="20.5" width="4.6" height="23" rx="2.3"/>
    <rect x="42.5" y="17" width="4.6" height="30" rx="2.3"/>
    <rect x="50" y="24" width="4.6" height="16" rx="2.3"/>
  </g>
</svg>
`

await writeFile(resolve(outDir, 'app-icon.svg'), appIcon)
await writeFile(resolve(outDir, 'favicon.svg'), favicon)

const sources = [
  { svg: appIcon, file: 'icon-192.png', size: 192 },
  { svg: appIcon, file: 'icon-512.png', size: 512 },
  { svg: appIcon, file: 'icon-maskable-192.png', size: 192 },
  { svg: appIcon, file: 'icon-maskable-512.png', size: 512 },
  { svg: appIcon, file: 'apple-touch-icon.png', size: 180 },
  { svg: favicon, file: 'favicon-32.png', size: 32 },
]

for (const { svg, file, size } of sources) {
  await sharp(Buffer.from(svg)).resize(size, size).png({ compressionLevel: 9 }).toFile(resolve(outDir, file))
}
console.log('icons generated in public/icons')
