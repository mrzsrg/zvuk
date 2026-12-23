/**
 * Сквозная проверка собранного приложения (dist/) в реальном Chrome через Playwright.
 *
 * Запуск:
 *   npm run build
 *   npm run test:e2e
 *
 * Переменные окружения:
 *   E2E_URL   — адрес уже запущенного preview/хостинга (по умолчанию поднимается vite preview на 4173)
 *   E2E_HEADED=1 — показать окно браузера
 *   E2E_KEEP=1   — не удалять артефакты (скриншоты, скачанные файлы) из tests/.output
 *
 * Для проверки кодека/длительности/битрейта нужен ffprobe в PATH (без него проверка файлов пропускается).
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'tests', '.output')
const SHOTS = join(OUT, 'shots')
const PORT = 4173
const BASE = process.env.E2E_URL ?? `http://127.0.0.1:${PORT}/`
// Базовый путь приложения: '/' для корня или '/zvuk/' для GitHub Pages и других подпапок (см. APP_BASE).
const BASE_PATH = new URL(BASE).pathname.replace(/\/?$/, '/')
const HEADED = process.env.E2E_HEADED === '1'
const KEEP = process.env.E2E_KEEP === '1'
const SAMPLE = join(ROOT, 'tests', 'fixtures', 'sample.mp4')
const LONG = join(ROOT, 'tests', 'fixtures', 'long.m4a')
const SILENT = join(ROOT, 'tests', 'fixtures', 'silent.mp4')

/* ───────────── Вспомогательные функции ───────────── */

let passed = 0
const failures = []

function check(condition, message, details = '') {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${message}`)
  } else {
    failures.push(message)
    console.error(`  ✗ ${message}${details ? ` — ${details}` : ''}`)
  }
}

function section(title) {
  console.log(`\n${title}`)
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) throw new Error('Не найден Chrome/Edge. Укажите путь в переменной CHROME_PATH.')
  return found
}

function hasFfprobe() {
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function ffprobe(file) {
  const raw = execFileSync(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries',
      'format=duration,bit_rate,format_name:format_tags=title:stream=codec_type,codec_name,sample_rate,channels,bit_rate',
      '-of', 'json',
      file,
    ],
    { encoding: 'utf8' },
  )
  return JSON.parse(raw)
}

function fileSize(file) {
  try {
    return readFileSync(file).length
  } catch {
    return 0
  }
}

async function ensureServer() {
  const ping = async () => {
    try {
      const res = await fetch(BASE, { signal: AbortSignal.timeout(1500) })
      return res.ok
    } catch {
      return false
    }
  }
  if (await ping()) return null
  if (process.env.E2E_URL) throw new Error(`Сервер по адресу ${BASE} недоступен.`)

  console.log('Поднимаем vite preview…')
  const child = spawn(
    process.execPath,
    [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'],
    { cwd: ROOT, stdio: 'ignore' },
  )
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await ping()) return child
    await new Promise((r) => setTimeout(r, 250))
  }
  child.kill()
  throw new Error('vite preview не запустился за 15 секунд.')
}

async function text(page, selector) {
  return (await page.locator(selector).innerText()).trim()
}

/** Скриншот видимой области (без артефактов fixed/sticky-элементов, которые портит fullPage). */
async function shot(page, name, options = {}) {
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(SHOTS, name), ...options })
}

async function shotAt(page, name, position = 'top') {
  await page.evaluate((where) => {
    window.scrollTo(0, where === 'top' ? 0 : document.documentElement.scrollHeight)
  }, position)
  await page.waitForTimeout(380)
  await shot(page, name)
}

async function waitForText(page, selector, expected, timeout = 8000) {
  await page.waitForFunction(
    ({ selector, expected }) => {
      const node = document.querySelector(selector)
      return !!node && (node.textContent ?? '').trim() === expected
    },
    { selector, expected },
    { timeout },
  )
}

async function base64OfSharedFile(page) {
  return page.evaluate(async () => {
    const file = window.__lastShared
    if (!file) return null
    const bytes = new Uint8Array(await file.arrayBuffer())
    let binary = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
    }
    return { name: file.name, type: file.type, base64: btoa(binary) }
  })
}

function parseClock(value) {
  const match = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value.trim())
  if (!match) return NaN
  const [, h, m, s] = match
  return (Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)
}

/* ───────────── Сценарий ───────────── */

let server = null
let browser = null

try {
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(SHOTS, { recursive: true })
  server = await ensureServer()

  browser = await chromium.launch({
    executablePath: findChrome(),
    headless: !HEADED,
    args: ['--autoplay-policy=no-user-gesture-required'],
  })

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'ru-RU',
    acceptDownloads: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  })

  // Заглушка Web Share API: проверяем iOS-ветку «Поделиться» и запасное скачивание.
  await context.addInitScript(() => {
    window.__shareMode = 'ok'
    window.__shareCalls = []
    window.__lastShared = null
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: (data) => !!data && Array.isArray(data.files) && data.files.length > 0 && window.__shareMode !== 'unsupported',
    })
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (data) => {
        const files = Array.from(data?.files ?? [])
        window.__shareCalls.push({
          title: data?.title ?? null,
          files: files.map((file) => ({ name: file.name, type: file.type, size: file.size })),
        })
        if (window.__shareMode === 'abort') throw new DOMException('Пользователь отменил', 'AbortError')
        if (window.__shareMode === 'fail') throw new Error('Share недоступен')
        window.__lastShared = files[0] ?? null
      },
    })
  })

  const page = await context.newPage()
  const consoleErrors = []
  const failedRequests = []
  const downloads = []
  let downloadSeq = 0
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`))
  page.on('requestfailed', (request) => {
    // blob:-адреса аудиоплееров штатно отменяются при смене файла/остановке плеера,
    // а запросы, оборванные эмуляцией офлайна, не считаем ошибками.
    if (!/^https?:/.test(request.url())) return
    if (request.failure()?.errorText === 'net::ERR_INTERNET_DISCONNECTED') return
    failedRequests.push(`${request.url()} — ${request.failure()?.errorText}`)
  })
  page.on('download', async (download) => {
    const file = join(OUT, `download-${++downloadSeq}-${download.suggestedFilename()}`)
    const entry = { download, file, suggested: download.suggestedFilename(), saved: null }
    entry.saved = download.saveAs(file).catch(() => {})
    downloads.push(entry)
  })

  /* ── 1. Загрузка, PWA, офлайн ── */
  section('1. Загрузка приложения и PWA')
  await page.goto(BASE, { waitUntil: 'load' })
  check(await page.locator('#pickView').isVisible(), 'стартовый экран выбора файла виден')
  check((await text(page, '#pickTitle')).includes('Достаньте'), 'заголовок на русском отображается')

  const swState = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready
    for (let i = 0; i < 40 && !navigator.serviceWorker.controller; i += 1) {
      await new Promise((r) => setTimeout(r, 100))
    }
    const keys = await caches.keys()
    const cache = keys[0] ? await caches.open(keys[0]) : null
    const entries = cache ? (await cache.keys()).map((request) => new URL(request.url).pathname) : []
    return {
      active: !!reg.active,
      controller: !!navigator.serviceWorker.controller,
      keys,
      entries,
      manifestHref: document.querySelector('link[rel="manifest"]')?.getAttribute('href') ?? null,
    }
  })
  check(swState.active, 'service worker активирован')
  check(swState.controller, 'страница управляется service worker')
  check(!!swState.manifestHref && /manifest\.webmanifest$/.test(swState.manifestHref), 'манифест подключён')
  for (const asset of [
    'index.html',
    'manifest.webmanifest',
    'ffmpeg/ffmpeg-core.js',
    'ffmpeg/ffmpeg-core.wasm',
    'icons/apple-touch-icon.png',
    'icons/icon-192.png',
    'icons/icon-512.png',
  ]) {
    const path = BASE_PATH + asset
    check(swState.entries.includes(path), ` precache содержит ${path}`)
  }
  check(swState.entries.some((entry) => /\/assets\/worker-.*\.js$/.test(entry)), 'precache содержит воркер FFmpeg')
  check(swState.entries.some((entry) => /\/assets\/index-.*\.js$/.test(entry)), 'precache содержит основной бандл')

  const manifest = await page.evaluate(async () => {
    const href = document.querySelector('link[rel="manifest"]')?.getAttribute('href')
    const res = await fetch(href)
    return res.json()
  })
  check(manifest.display === 'standalone' && manifest.lang === 'ru', 'манифест: standalone, язык ru')
  check(Array.isArray(manifest.icons) && manifest.icons.length === 4, 'манифест: 4 иконки')

  // Все иконки и apple-touch-icon реально отдаются.
  const iconStatuses = await page.evaluate(async (basePath) => {
    const hrefs = ['icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/favicon.svg']
    const result = {}
    for (const href of hrefs) {
      const res = await fetch(basePath + href)
      result[href] = res.status
    }
    return result
  }, BASE_PATH)
  check(Object.values(iconStatuses).every((status) => status === 200), 'иконки доступны (HTTP 200)', JSON.stringify(iconStatuses))

  // Тост о готовности к офлайну появляется после установки service worker и precache.
  const offlineReadyToast = await page
    .waitForFunction(
      () => {
        const toast = document.querySelector('#toast')
        return (
          !!toast &&
          toast.classList.contains('is-visible') &&
          (toast.querySelector('#toastText')?.textContent ?? '').includes('Готово к работе офлайн')
        )
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  check(offlineReadyToast, 'после установки показан тост «Готово к работе офлайн»')
  await shotAt(page, '01-pick.png', 'top')

  /* ── 2. Офлайн-режим ── */
  section('2. Офлайн-режим')
  await context.setOffline(true)
  await page.reload({ waitUntil: 'load', timeout: 30000 })
  check(await page.locator('#pickView').isVisible(), 'приложение открывается без сети (офлайн reload)')
  check(
    await page.evaluate(() => !!navigator.serviceWorker.controller),
    'офлайн-страница всё ещё под управлением service worker',
  )

  /* ── 3. Проверка неподходящих файлов ── */
  section('3. Неподходящие файлы')
  await page.setInputFiles('#fileInput', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('просто текст') })
  await page.waitForFunction(() => document.querySelector('#toastText')?.textContent?.includes('не поддерживается'))
  check(true, 'текстовый файл отклонён с понятным сообщением')
  check(await page.locator('#pickView').isVisible(), 'экран выбора файла остался активным')

  await page.setInputFiles('#fileInput', { name: 'empty.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(0) })
  await page.waitForFunction(() => document.querySelector('#toastText')?.textContent?.includes('пустой'))
  check(true, 'пустой файл отклонён')

  /* ── 4. Выбор видео и редактор ── */
  section('4. Выбор видео и экран настроек')
  await page.setInputFiles('#fileInput', SAMPLE)
  await page.locator('#editView').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelector('#sourceMeta')?.textContent?.includes('00:08'), null, { timeout: 10000 })
  await page.waitForFunction(() => !document.querySelector('#convertBtn')?.disabled && !document.querySelector('#trimToggle')?.disabled, null, { timeout: 10000 })

  check((await text(page, '#sourceName')) === 'sample.mp4', 'имя исходника отображается')
  const sourceMeta = await text(page, '#sourceMeta')
  check(/^MP4 · [\d,]+ (КБ|МБ) · 00:08$/.test(sourceMeta), 'метаданные исходника: формат, размер, длительность', sourceMeta)
  check((await page.locator('#sourceThumb img').count()) === 1, 'обложка-кадр из видео получена')
  const thumbLoaded = await page.locator('#sourceThumb img').evaluate((img) => img.complete && img.naturalWidth > 0)
  check(thumbLoaded, 'обложка загрузилась')
  check((await text(page, '#convertBtnLabel')) === 'Сделать MP3', 'CTA по умолчанию: «Сделать MP3»')
  check((await text(page, '#ctaMetaLeft')) === 'MP3 · 192 кбит/с', 'подпись CTA: MP3 · 192 кбит/с')
  check((await text(page, '#ctaMetaRight')).startsWith('≈'), 'оценка размера в CTA показана')
  check((await text(page, '#trimSub')).includes('Весь файл целиком'), 'обрезка по умолчанию выключена')
  check((await text(page, '#trimReadout')) === '00:08.0', 'длительность фрагмента: 00:08.0')
  await shotAt(page, '02-edit-top.png', 'top')
  await shotAt(page, '02-edit-bottom.png', 'bottom')

  /* ── 5. Формат, битрейт, сохранение настроек ── */
  section('5. Формат и битрейт')
  await page.click('#formatM4a')
  check((await page.getAttribute('#formatM4a', 'aria-checked')) === 'true', 'M4A выбран')
  check((await page.getAttribute('#formatMp3', 'aria-checked')) === 'false', 'MP3 снят')
  check((await text(page, '#convertBtnLabel')) === 'Сделать M4A', 'CTA изменился на M4A')
  const m4aBitrates = await page.locator('#bitrateSeg .seg-btn').allInnerTexts()
  check(m4aBitrates.join(',') === '128,192,256', 'битрейты M4A: 128, 192, 256', m4aBitrates.join(','))
  await page.click('#bitrateSeg .seg-btn[data-bitrate="256"]')
  check((await page.getAttribute('#bitrateSeg .seg-btn[data-bitrate="256"]', 'aria-checked')) === 'true', 'битрейт M4A 256 выбран')
  check((await text(page, '#qualityHint')).startsWith('256 кбит/с'), 'подсказка качества обновилась')
  check((await text(page, '#ctaMetaLeft')) === 'M4A · 256 кбит/с', 'CTA показывает M4A · 256 кбит/с')

  const prefs = await page.evaluate(() => JSON.parse(localStorage.getItem('zvuk:prefs:v1') ?? '{}'))
  check(prefs.format === 'm4a' && prefs.bitrateByFormat?.m4a === 256, 'настройки сохранены в localStorage')

  await page.click('#formatMp3')
  check((await page.getAttribute('#bitrateSeg .seg-btn[data-bitrate="192"]', 'aria-checked')) === 'true', 'у MP3 свой сохранённый битрейт 192')
  check((await text(page, '#convertBtnLabel')) === 'Сделать MP3', 'CTA вернулся к MP3')

  // Клавиатурная навигация по битрейтам.
  await page.locator('#bitrateSeg .seg-btn[data-bitrate="192"]').focus()
  await page.keyboard.press('ArrowRight')
  check((await page.getAttribute('#bitrateSeg .seg-btn[data-bitrate="320"]', 'aria-checked')) === 'true', 'стрелка вправо переключает битрейт на 320')
  await page.keyboard.press('ArrowLeft')
  check((await page.getAttribute('#bitrateSeg .seg-btn[data-bitrate="192"]', 'aria-checked')) === 'true', 'стрелка влево возвращает 192')

  /* ── 6. Обрезка и прослушивание ── */
  section('6. Обрезка и прослушивание фрагмента')
  await page.locator('label.switch').click()
  check(await page.isChecked('#trimToggle'), 'переключатель обрезки включён')
  check(!(await page.locator('#trimControls').getAttribute('class')).includes('is-off'), 'контролы обрезки активны')
  check((await text(page, '#trimRange')) === '00:00.0 – 00:08.0', 'диапазон по умолчанию: 00:00.0 – 00:08.0')
  check((await text(page, '#startHandle')).length >= 0 && (await page.getAttribute('#startHandle', 'aria-valuenow')) === '0', 'начало: 0 с')
  check((await page.getAttribute('#endHandle', 'aria-valuenow')) === '8', 'конец: 8 с')

  const startPlus = page.locator('.step-btn[data-bound="start"][data-delta="1"]')
  const endMinus = page.locator('.step-btn[data-bound="end"][data-delta="-1"]')
  await startPlus.click()
  await startPlus.click()
  check((await text(page, '#startOutput')) === '00:02.0', 'начало сдвинуто на 00:02.0')
  check((await text(page, '#trimRange')) === '00:02.0 – 00:08.0', 'диапазон: 00:02.0 – 00:08.0')
  check((await text(page, '#trimReadout')) === '00:06.0', 'длительность фрагмента: 00:06.0')
  check((await page.locator('.step-btn[data-bound="start"][data-delta="-1"]').isDisabled()) === false, 'шаг «−» для начала доступен')

  await endMinus.click()
  await endMinus.click()
  check((await text(page, '#endOutput')) === '00:06.0', 'конец сдвинут на 00:06.0')
  check((await text(page, '#trimRange')) === '00:02.0 – 00:06.0', 'диапазон: 00:02.0 – 00:06.0')
  check((await text(page, '#trimReadout')) === '00:04.0', 'длительность фрагмента: 00:04.0')
  check((await text(page, '#ctaMetaRight')) === '≈ 98 КБ', 'оценка размера пересчитана под фрагмент (≈ 98 КБ)')
  check((await text(page, '#qualityHint')).includes('примерно 98 КБ'), 'подсказка качества показывает оценку фрагмента')

  // Перетаскивание ручки конца мышью (pointer events) с 6 с до 5 с, затем возвращаем кнопкой «+».
  const timeline = await page.locator('#timeline').boundingBox()
  const endBox = await page.locator('#endHandle').boundingBox()
  const targetX = timeline.x + 14 + (timeline.width - 28) * (5 / 8)
  const targetY = endBox.y + endBox.height / 2
  await page.mouse.move(endBox.x + endBox.width / 2, targetY)
  await page.mouse.down()
  await page.mouse.move(targetX, targetY, { steps: 8 })
  await page.mouse.up()
  check((await page.getAttribute('#endHandle', 'aria-valuenow')) === '5', 'перетаскивание ручки конца: 5 с', await page.getAttribute('#endHandle', 'aria-valuenow'))
  check((await text(page, '#trimReadout')) === '00:03.0', 'после перетаскивания длительность 00:03.0', await text(page, '#trimReadout'))
  await page.locator('.step-btn[data-bound="end"][data-delta="1"]').click()
  check((await text(page, '#endOutput')) === '00:06.0', 'кнопка «+» вернула конец на 00:06.0')

  // Клавиатура на ручках.
  await page.locator('#startHandle').focus()
  await page.keyboard.press('ArrowRight')
  check((await text(page, '#startOutput')) === '00:02.1', 'стрелка на ручке начала: шаг 0,1 с')
  await page.keyboard.press('ArrowLeft')
  check((await text(page, '#startOutput')) === '00:02.0', 'стрелка влево возвращает 00:02.0')
  await page.keyboard.press('Shift+ArrowRight')
  check((await text(page, '#startOutput')) === '00:03.0', 'Shift+стрелка: шаг 1 с')
  await page.keyboard.press('Shift+ArrowLeft')

  // Минимальная длина фрагмента 0,5 с: пытаемся сдвинуть начало за конец.
  for (let i = 0; i < 6; i += 1) await page.keyboard.press('Shift+ArrowRight')
  check(parseClock(await text(page, '#startOutput')) <= 5.5, 'начало не заходит за конец минус 0,5 с')
  // 5.5 → 2.5 тремя шагами по 1 с, затем 2.5 → 2.0 пятью шагами по 0,1 с.
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Shift+ArrowLeft')
  for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowLeft')
  check((await text(page, '#startOutput')) === '00:02.0', 'начало возвращено на 00:02.0', await text(page, '#startOutput'))

  await page.evaluate(() => {
    const node = document.getElementById('trimControls')
    if (node) window.scrollTo(0, node.getBoundingClientRect().top + window.scrollY - 84)
  })
  await shot(page, '03-edit-trim.png')

  // Прослушивание исходника в границах фрагмента.
  await page.click('#previewBtn')
  await page.waitForFunction(() => document.querySelector('#previewTitle')?.textContent === 'Пауза', null, { timeout: 5000 })
  check(true, 'прослушивание запускается')
  const previewSubChanged = await page
    .waitForFunction(
      () => {
        const value = document.querySelector('#previewSub')?.textContent ?? ''
        return value !== '00:00 / 00:04.0' && /^00:0[1-4] \/ 00:04\.0$/.test(value)
      },
      null,
      { timeout: 4000 },
    )
    .then(() => true)
    .catch(() => false)
  const previewSub = await text(page, '#previewSub')
  check(previewSubChanged, 'таймер прослушивания идёт и показывает позицию внутри фрагмента', previewSub)
  const previewState = await page.evaluate(() => {
    const audio = document.querySelector('#previewAudio')
    return { currentTime: audio.currentTime, paused: audio.paused }
  })
  check(previewState.currentTime >= 2.2 && previewState.currentTime < 6, 'воспроизведение началось с 2-й секунды исходника (граница фрагмента)', JSON.stringify(previewState))
  await page.click('#previewBtn')
  await page.waitForFunction(() => document.querySelector('#previewTitle')?.textContent === 'Прослушать', null, { timeout: 3000 })
  const previewAfter = await page.evaluate(() => document.querySelector('#previewAudio').currentTime)
  check(previewAfter >= 1.9 && previewAfter <= 2.2, 'после остановки плеер возвращается к началу фрагмента', String(previewAfter))

  /* ── 7. Конвертация MP3 (офлайн) с обрезкой ── */
  section('7. Конвертация MP3 с обрезкой (без сети)')
  await page.evaluate(() => {
    window.__progressLog = []
    const card = document.getElementById('progressCard')
    const record = () => {
      window.__progressLog.push({
        stage: card.dataset.stage,
        percent: document.getElementById('progressPercent').textContent,
        title: document.getElementById('progressTitle').textContent,
        subtitle: document.getElementById('progressSub').textContent,
      })
    }
    new MutationObserver(record).observe(card, {
      attributes: true,
      attributeFilter: ['data-stage'],
      subtree: true,
      childList: true,
      characterData: true,
    })
  })

  const convertMp3Started = Date.now()
  await page.click('#convertBtn')
  await page.locator('#progressView').waitFor({ state: 'visible' })
  check((await text(page, '#progressFormatBadge')) === 'MP3', 'экран прогресса: бейдж MP3')
  check((await text(page, '#progressFileName')) === 'sample.mp4', 'экран прогресса: имя файла')
  check((await text(page, '#progressDetails')) === '192 кбит/с · 00:02.0–00:06.0 · 00:04.0', 'экран прогресса: параметры фрагмента', await text(page, '#progressDetails'))

  await page.locator('#resultView').waitFor({ state: 'visible', timeout: 90000 })
  const mp3Seconds = ((Date.now() - convertMp3Started) / 1000).toFixed(1)
  console.log(`  · конвертация MP3 заняла ${mp3Seconds} с (офлайн, вместе с запуском движка)`)
  const progressLog = await page.evaluate(() => window.__progressLog)
  const stages = [...new Set(progressLog.map((entry) => entry.stage))]
  console.log(`  · стадии прогресса: ${stages.join(' → ')}; замеров: ${progressLog.length}`)
  check(stages.includes('loading') && stages.includes('reading') && stages.includes('converting') && stages.includes('finishing'), 'пройдены все стадии: loading → reading → converting → finishing', stages.join(','))
  check(progressLog.some((entry) => entry.stage === 'converting' && Number(entry.percent) > 0 && Number(entry.percent) <= 100), 'процент прогресса обновлялся во время конвертации')

  check((await text(page, '#resultTitle')) === 'Звук собран', 'заголовок результата')
  check((await text(page, '#resultSub')) === 'Фрагмент 00:02.0 – 00:06.0', 'подзаголовок: фрагмент 00:02.0 – 00:06.0', await text(page, '#resultSub'))
  check((await text(page, '#resultFormatBadge')) === 'MP3', 'бейдж результата: MP3')
  check((await text(page, '#resultFileName')) === 'sample_00-02-00-06.mp3', 'имя файла: sample_00-02-00-06.mp3', await text(page, '#resultFileName'))
  check((await text(page, '#resultMeta')).startsWith('192 кбит/с · '), 'метаданные результата: битрейт и размер', await text(page, '#resultMeta'))
  check((await page.locator('#playerArt img').count()) === 1, 'в плеере использована обложка исходника')
  await page.waitForFunction(() => document.querySelector('#statDuration')?.textContent !== '00:00.0', null, { timeout: 8000 })
  const mp3UiDuration = parseClock(await text(page, '#statDuration'))
  check(mp3UiDuration >= 3.8 && mp3UiDuration <= 4.3, 'длительность результата в UI ≈ 4 с', await text(page, '#statDuration'))
  check((await text(page, '#statSize')) !== '0 КБ' && (await text(page, '#statSize')) !== '0 Б', 'размер результата показан', await text(page, '#statSize'))
  check((await text(page, '#statTime')) !== '0 с', 'время обработки показано', await text(page, '#statTime'))
  check((await text(page, '#saveBtnLabel')) === 'Сохранить в Файлы', 'iOS + canShare: кнопка «Сохранить в Файлы»')
  check((await text(page, '#saveHint')).includes('Сохранить в Файлы'), 'подсказка про меню iOS')
  await shotAt(page, '04-result-mp3-top.png', 'top')
  await shotAt(page, '04-result-mp3-bottom.png', 'bottom')
  await page.evaluate(() => window.scrollTo(0, 0))

  // Плеер результата.
  await page.click('#resultPlayBtn')
  await page.waitForFunction(() => document.querySelector('#resultPlayBtn')?.classList.contains('is-playing'), null, { timeout: 5000 })
  await page.waitForTimeout(900)
  const playing = await page.evaluate(() => {
    const audio = document.querySelector('#resultAudio')
    return { paused: audio.paused, currentTime: audio.currentTime }
  })
  check(!playing.paused && playing.currentTime > 0.3, 'результат воспроизводится', JSON.stringify(playing))
  await page.click('#resultPlayBtn')
  await page.waitForFunction(() => !document.querySelector('#resultPlayBtn')?.classList.contains('is-playing'), null, { timeout: 3000 })
  check(true, 'пауза результата работает')

  await page.locator('#resultSeek').evaluate((node) => {
    node.value = '2'
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await page.waitForTimeout(250)
  const seeked = await page.evaluate(() => ({
    currentTime: document.querySelector('#resultAudio').currentTime,
    label: document.querySelector('#resultCurrent').textContent,
  }))
  check(Math.abs(seeked.currentTime - 2) < 0.35 && seeked.label === '00:02', 'перемотка результата работает', JSON.stringify(seeked))

  // Сохранение через Web Share API (iOS).
  await page.click('#saveBtn')
  await page.waitForFunction(() => window.__shareCalls.length === 1, null, { timeout: 5000 })
  const share = await page.evaluate(() => window.__shareCalls[0])
  check(share.files.length === 1 && share.files[0].name === 'sample_00-02-00-06.mp3', 'navigator.share получил готовый файл', JSON.stringify(share))
  check(share.files[0].type === 'audio/mpeg' && share.files[0].size > 80000, 'файл для share: audio/mpeg, размер > 80 КБ', JSON.stringify(share.files[0]))
  check(share.title === 'sample_00-02-00-06.mp3', 'заголовок share — имя файла')
  check(downloads.length === 0, 'при успешном share запасное скачивание не запускается')
  const shared = await base64OfSharedFile(page)
  const sharedPath = join(OUT, 'shared-sample-trim.mp3')
  writeFileSync(sharedPath, Buffer.from(shared.base64, 'base64'))
  check(fileSize(sharedPath) === share.files[0].size, 'содержимое share-файла получено полностью')

  if (hasFfprobe()) {
    const info = ffprobe(sharedPath)
    const audio = info.streams.find((stream) => stream.codec_type === 'audio')
    const duration = Number(info.format.duration)
    const bitrate = Number(info.format.bit_rate)
    console.log(`  · ffprobe: ${audio?.codec_name}, ${audio?.sample_rate} Гц, ${Math.round(bitrate / 1000)} кбит/с, ${duration.toFixed(2)} с, title=${JSON.stringify(info.format.tags?.title)}`)
    check(audio?.codec_name === 'mp3', 'ffprobe: кодек mp3')
    check(Number(audio?.sample_rate) === 44100, 'ffprobe: частота 44100 Гц')
    check(bitrate > 170000 && bitrate < 215000, 'ffprobe: битрейт около 192 кбит/с', String(bitrate))
    check(duration >= 3.8 && duration <= 4.25, 'ffprobe: длительность обрезанного MP3 ≈ 4 с', duration.toFixed(3))
    check(info.format.tags?.title === 'sample', 'ffprobe: тег title = sample', String(info.format.tags?.title))
  } else {
    console.log('  · ffprobe не найден — проверка параметров файла пропущена')
  }

  /* ── 8. M4A целиком, скачивание и запасные ветки share ── */
  section('8. M4A без обрезки и скачивание')
  await page.click('#editAgainBtn')
  await page.locator('#editView').waitFor({ state: 'visible' })
  check(await page.isChecked('#trimToggle'), 'после «Изменить настройки» обрезка сохраняется')
  await page.locator('label.switch').click()
  check(!(await page.isChecked('#trimToggle')), 'обрезка выключена')
  check((await text(page, '#trimSub')).includes('Весь файл целиком'), 'подпись снова «Весь файл целиком»')
  await page.click('#formatM4a')
  await page.click('#bitrateSeg .seg-btn[data-bitrate="256"]')
  check((await text(page, '#convertBtnLabel')) === 'Сделать M4A', 'CTA: Сделать M4A')
  check((await text(page, '#ctaMetaLeft')) === 'M4A · 256 кбит/с', 'CTA: M4A · 256 кбит/с')

  // В этом сценарии canShare недоступен → кнопка должна предложить скачивание.
  await page.evaluate(() => {
    window.__shareMode = 'unsupported'
  })
  await page.click('#convertBtn')
  await page.locator('#resultView').waitFor({ state: 'visible', timeout: 90000 })
  check((await text(page, '#resultSub')) === 'Весь файл целиком', 'подзаголовок: весь файл целиком')
  check((await text(page, '#resultFormatBadge')) === 'M4A', 'бейдж результата: M4A')
  check((await text(page, '#resultFileName')) === 'sample.m4a', 'имя файла: sample.m4a', await text(page, '#resultFileName'))
  check((await text(page, '#resultMeta')).startsWith('256 кбит/с · '), 'метаданные результата: 256 кбит/с', await text(page, '#resultMeta'))
  check((await text(page, '#saveBtnLabel')) === 'Скачать файл', 'без canShare: кнопка «Скачать файл»')
  check((await text(page, '#saveHint')).includes('«Загрузки»'), 'подсказка: файл попадёт в «Файлы» → «Загрузки»')

  await page.waitForFunction(() => {
    const value = document.querySelector('#statDuration')?.textContent ?? ''
    return value !== '00:00.0' && value !== '—'
  }, null, { timeout: 8000 })
  const m4aUiDuration = parseClock(await text(page, '#statDuration'))
  check(m4aUiDuration >= 7.7 && m4aUiDuration <= 8.4, 'длительность M4A в UI ≈ 8 с', await text(page, '#statDuration'))
  await shotAt(page, '05-result-m4a-top.png', 'top')
  await shotAt(page, '05-result-m4a-bottom.png', 'bottom')

  const downloadCountBefore = downloads.length
  const downloadPromise = page.waitForEvent('download', { timeout: 10000 })
  await page.click('#saveBtn')
  await downloadPromise
  await page.waitForFunction(() => document.querySelector('#toastText')?.textContent?.includes('«Загрузки»'), null, { timeout: 3000 })
  const m4aDownload = downloads[downloads.length - 1]
  await m4aDownload.saved
  check(m4aDownload && m4aDownload.suggested === 'sample.m4a', 'скачивание: suggestedFilename = sample.m4a', m4aDownload?.suggested)
  check(downloads.length === downloadCountBefore + 1, 'скачивание запущено один раз')
  check(fileSize(m4aDownload.file) > 200000, 'скачанный M4A не пустой', String(fileSize(m4aDownload.file)))

  if (hasFfprobe()) {
    const info = ffprobe(m4aDownload.file)
    const audio = info.streams.find((stream) => stream.codec_type === 'audio')
    const duration = Number(info.format.duration)
    const bitrate = Number(info.format.bit_rate)
    console.log(`  · ffprobe: ${audio?.codec_name}, ${audio?.sample_rate} Гц, ${Math.round(bitrate / 1000)} кбит/с, ${duration.toFixed(2)} с, title=${JSON.stringify(info.format.tags?.title)}, format=${info.format.format_name}`)
    check(audio?.codec_name === 'aac', 'ffprobe: кодек aac')
    check(Number(audio?.sample_rate) === 44100, 'ffprobe: частота 44100 Гц')
    check(bitrate > 230000 && bitrate < 285000, 'ffprobe: битрейт около 256 кбит/с', String(bitrate))
    check(duration >= 7.8 && duration <= 8.3, 'ffprobe: длительность M4A ≈ 8 с', duration.toFixed(3))
    check(info.format.tags?.title === 'sample', 'ffprobe: тег title = sample', String(info.format.tags?.title))
  }

  // share отклонён пользователем (AbortError) → без скачивания, без тоста.
  await page.evaluate(() => {
    window.__shareMode = 'abort'
  })
  const callsBeforeAbort = await page.evaluate(() => window.__shareCalls.length)
  const countBeforeAbort = downloads.length
  await page.evaluate(() => {
    document.querySelector('#toast').classList.remove('is-visible')
  })
  await page.click('#saveBtn')
  await page.waitForFunction((expected) => window.__shareCalls.length === expected, callsBeforeAbort + 1, { timeout: 5000 })
  await page.waitForTimeout(700)
  const afterAbort = await page.evaluate(() => ({
    toastVisible: document.querySelector('#toast').classList.contains('is-visible'),
    toastText: document.querySelector('#toastText').textContent,
  }))
  check(downloads.length === countBeforeAbort, 'AbortError: запасное скачивание не запускается')
  check(!afterAbort.toastVisible, 'AbortError: тост об ошибке не показывается', JSON.stringify(afterAbort))

  // share упал с ошибкой → запасное скачивание + тост.
  await page.evaluate(() => {
    window.__shareMode = 'fail'
  })
  const countBeforeFail = downloads.length
  const failDownload = page.waitForEvent('download', { timeout: 10000 })
  await page.click('#saveBtn')
  await failDownload
  await page.waitForFunction(() => document.querySelector('#toastText')?.textContent?.includes('Не удалось открыть меню'), null, { timeout: 3000 })
  check(downloads.length === countBeforeFail + 1, 'ошибка share: сработало запасное скачивание')
  check(true, 'ошибка share: показан тост про скачивание')

  await page.click('#againBtn')
  await page.locator('#pickView').waitFor({ state: 'visible' })
  check(true, 'кнопка «Другой файл» возвращает на стартовый экран')

  /* ── 9. Длинный аудиофайл, прогресс и отмена ── */
  section('9. Аудиофайл 90 с: прогресс и отмена')
  await page.setInputFiles('#fileInput', LONG)
  await page.locator('#editView').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelector('#sourceMeta')?.textContent?.includes('01:30'), null, { timeout: 10000 })
  await page.waitForFunction(() => !document.querySelector('#trimToggle')?.disabled, null, { timeout: 10000 })
  const longMeta = await text(page, '#sourceMeta')
  check(longMeta.includes('M4A') && longMeta.includes('01:30'), 'аудиофайл: метаданные M4A · 01:30', longMeta)
  check((await page.locator('#sourceThumb svg').count()) === 1 && (await page.locator('#sourceThumb img').count()) === 0, 'для аудио показывается иконка волны, а не кадр')
  check((await text(page, '#trimReadout')) === '01:30.0', 'длительность 01:30.0')

  await page.click('#formatMp3')
  check((await page.getAttribute('#bitrateSeg .seg-btn[data-bitrate="192"]', 'aria-checked')) === 'true', 'выбран MP3 192')
  await page.click('#convertBtn')
  await page.locator('#progressView').waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => {
      const card = document.querySelector('#progressCard')
      const percent = Number(document.querySelector('#progressPercent')?.textContent ?? '0')
      return card?.dataset.stage === 'converting' && percent >= 2 && percent < 100
    },
    null,
    { timeout: 60000 },
  )
  const mid = await page.evaluate(() => ({
    stage: document.querySelector('#progressCard').dataset.stage,
    percent: Number(document.querySelector('#progressPercent').textContent),
    title: document.querySelector('#progressTitle').textContent,
    sub: document.querySelector('#progressSub').textContent,
    elapsed: document.querySelector('#progressElapsed').textContent,
    eta: document.querySelector('#progressEta').textContent,
    fill: document.querySelector('#progressFill').style.width,
    inflight: !!localStorage.getItem('zvuk:inflight:v1'),
  }))
  console.log(`  · середина конвертации: ${JSON.stringify(mid)}`)
  check(mid.title === 'Конвертируем в MP3', 'заголовок прогресса: «Конвертируем в MP3»', mid.title)
  check(mid.sub === 'Весь файл · 192 кбит/с', 'подзаголовок прогресса: «Весь файл · 192 кбит/с»', mid.sub)
  check(mid.percent >= 2 && mid.percent < 100, 'процент растёт постепенно', String(mid.percent))
  check(mid.eta.startsWith('осталось') || mid.eta === 'оцениваем…' || mid.eta === 'почти готово', 'ETA отображается', mid.eta)
  check(mid.inflight, 'во время конвертации выставлен флаг zvuk:inflight:v1')
  await shot(page, '06-progress.png', { fullPage: true })

  await page.click('#cancelBtn')
  await page.locator('#editView').waitFor({ state: 'visible', timeout: 15000 })
  await waitForText(page, '#toastText', 'Конвертация отменена')
  check(true, 'отмена возвращает в редактор с тостом «Конвертация отменена»')
  check(await page.locator('#resultView').isHidden(), 'результат после отмены не показан')
  await page.waitForFunction(() => !document.querySelector('#convertBtn')?.disabled, null, { timeout: 5000 })
  const afterCancel = await page.evaluate(() => ({
    inflight: localStorage.getItem('zvuk:inflight:v1'),
    toast: document.querySelector('#toastText').textContent,
  }))
  check(afterCancel.inflight === null, 'флаг inflight снят после отмены')
  await page.waitForTimeout(1200)
  check(await page.locator('#editView').isVisible(), 'редактор остаётся активным после отмены')

  /* ── 10. Ошибка конвертации ── */
  section('10. Ошибка конвертации битого файла')
  await page.setInputFiles('#fileInput', {
    name: 'broken.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.from('this is definitely not an mp4 file'),
  })
  await page.waitForFunction(() => document.querySelector('#sourceName')?.textContent === 'broken.mp4')
  await page.waitForFunction(() => !document.querySelector('#convertBtn')?.disabled, null, { timeout: 12000 })
  check(await page.locator('#trimToggle').isDisabled(), 'для файла без длительности обрезка недоступна')
  check((await text(page, '#trimSub')).includes('Длительность не определилась'), 'подсказка: длительность не определилась', await text(page, '#trimSub'))
  await page.click('#convertBtn')
  await page.locator('#errorModal').waitFor({ state: 'visible', timeout: 60000 })
  await page.waitForTimeout(400)
  check((await text(page, '#errorTitle')) === 'Не получилось конвертировать', 'заголовок окна ошибки')
  const errorMessage = await text(page, '#errorMessage')
  check(errorMessage.includes('Не удалось прочитать этот файл'), 'понятное сообщение об ошибке формата', errorMessage)
  check(errorMessage.includes('формат или кодек не поддерживается'), 'сообщение не путает ошибку формата с нехваткой памяти')
  check(!(await page.locator('#errorDetails').isHidden()), 'блок технических подробностей показан')
  await page.locator('#errorDetails summary').click()
  const errorLog = await page.locator('#errorLog').textContent()
  check(/invalid data found/i.test(errorLog) && /moov atom/i.test(errorLog), 'технические подробности содержат лог FFmpeg', errorLog)
  check(await page.locator('#errorRetryBtn').isVisible(), 'кнопка «Попробовать снова» доступна')
  await shot(page, '07-error-modal.png')

  // «Попробовать снова» запускает новую попытку и снова приводит к ошибке.
  await page.click('#errorRetryBtn')
  await page.locator('#progressView').waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForFunction(
    () => {
      const modal = document.querySelector('#errorModal')
      return !!modal && modal.classList.contains('is-open') && modal.querySelector('#errorDetails')?.hidden === false
    },
    null,
    { timeout: 60000 },
  )
  const retryMessage = await text(page, '#errorMessage')
  check(retryMessage.includes('Не удалось прочитать этот файл'), 'повторная попытка снова приводит к той же понятной ошибке', retryMessage)
  await page.click('#errorEditBtn')
  await page.waitForFunction(() => document.querySelector('#errorModal')?.hidden === true, null, { timeout: 3000 })
  await page.locator('#editView').waitFor({ state: 'visible' })
  check(true, '«Изменить настройки» закрывает ошибку и возвращает в редактор')

  // Видео без звуковой дорожки.
  await page.setInputFiles('#fileInput', SILENT)
  await page.waitForFunction(() => document.querySelector('#sourceName')?.textContent === 'silent.mp4')
  await page.waitForFunction(() => !document.querySelector('#convertBtn')?.disabled, null, { timeout: 12000 })
  check((await text(page, '#sourceMeta')).includes('00:03'), 'видео без звука: длительность определилась', await text(page, '#sourceMeta'))
  await page.click('#convertBtn')
  await page.waitForFunction(() => {
    const modal = document.querySelector('#errorModal')
    return modal && !modal.hidden && modal.classList.contains('is-open') && modal.querySelector('#errorMessage')?.textContent?.includes('нет звуковой дорожки')
  }, null, { timeout: 60000 })
  check(true, 'видео без звука: сообщение «нет звуковой дорожки»')
  await page.click('#errorEditBtn')
  await page.waitForFunction(() => document.querySelector('#errorModal')?.hidden === true, null, { timeout: 3000 })
  await page.locator('#editView').waitFor({ state: 'visible' })

  /* ── 11. Установка, уведомление о прерванной конвертации, адаптивность ── */
  section('11. Модальное окно установки и адаптивность')
  await page.setViewportSize({ width: 320, height: 568 })
  await shotAt(page, '08-edit-320-top.png', 'top')
  const overflow320 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  check(overflow320 <= 0, 'нет горизонтальной прокрутки на 320 px в редакторе', String(overflow320))
  await shotAt(page, '08-edit-320-bottom.png', 'bottom')
  await page.setViewportSize({ width: 375, height: 667 })
  await shotAt(page, '09-edit-375-top.png', 'top')
  await shotAt(page, '09-edit-375-bottom.png', 'bottom')
  await page.setViewportSize({ width: 390, height: 844 })
  const overflow390 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  check(overflow390 <= 0, 'нет горизонтальной прокрутки на 390 px в редакторе', String(overflow390))

  await page.click('#editBackBtn')
  await page.locator('#pickView').waitFor({ state: 'visible' })
  check(true, 'кнопка «К выбору» возвращает на стартовый экран')
  await shotAt(page, '10-pick-390.png', 'top')

  // Модальное окно установки.
  await page.click('#installBtn')
  await page.locator('#installSheet').waitFor({ state: 'visible' })
  await page.waitForTimeout(320)
  check((await text(page, '#installTitle')) === 'Добавьте на экран «Домой»', 'окно установки: заголовок')
  check((await page.locator('#installSteps li').count()) === 3, 'окно установки: 3 шага для Safari')
  check((await text(page, '#installNote')).includes('HTTPS'), 'окно установки: примечание про HTTPS')
  const focusInModal = await page.evaluate(() => document.activeElement?.id)
  check(focusInModal === 'installCloseBtn', 'фокус перенесён в окно установки', String(focusInModal))
  await shot(page, '11-install-sheet.png')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('#installSheet')?.hidden === true, null, { timeout: 3000 })
  check(true, 'Escape закрывает окно установки')
  await page.waitForTimeout(100)
  const focusRestored = await page.evaluate(() => document.activeElement?.id)
  check(focusRestored === 'installBtn', 'фокус возвращается на кнопку установки', String(focusRestored))

  // Уведомление о прерванной конвертации.
  await page.evaluate(() => {
    localStorage.setItem('zvuk:inflight:v1', JSON.stringify({ at: Date.now(), name: 'video.mp4' }))
  })
  await page.reload({ waitUntil: 'load' })
  await page.locator('#pickView').waitFor({ state: 'visible' })
  check(await page.locator('#crashNotice').isVisible(), 'после прерванной конвертации показано уведомление')
  await shotAt(page, '12-crash-notice.png', 'top')
  await page.click('#crashNoticeClose')
  check(await page.locator('#crashNotice').isHidden(), 'уведомление закрывается')
  await page.reload({ waitUntil: 'load' })
  await page.waitForTimeout(500)
  check(await page.locator('#crashNotice').isHidden(), 'повторно уведомление не появляется')

  // Настройки переживают перезагрузку.
  const persisted = await page.evaluate(() => JSON.parse(localStorage.getItem('zvuk:prefs:v1') ?? '{}'))
  check(
    persisted.format === 'mp3' && persisted.bitrateByFormat?.mp3 === 192 && persisted.bitrateByFormat?.m4a === 256,
    'выбранные формат и битрейты сохраняются между запусками',
    JSON.stringify(persisted),
  )

  /* ── 12. Консоль и сеть ── */
  section('12. Консоль и сетевые запросы')
  console.log('  · ошибки консоли:', consoleErrors.length ? JSON.stringify(consoleErrors) : 'нет')
  check(consoleErrors.length === 0, 'в консоли нет ошибок', consoleErrors.join(' | '))
  check(failedRequests.length === 0, 'нет неожиданных сетевых сбоев', failedRequests.join(' | '))

  await context.setOffline(false)
  await context.close()
} catch (error) {
  failures.push(`Исключение: ${error?.message ?? error}`)
  console.error('\nСценарий прерван:', error)
} finally {
  if (browser) await browser.close().catch(() => {})
  if (server) server.kill()
}

console.log(`\n${'─'.repeat(50)}`)
if (failures.length === 0) {
  console.log(`✅ Все проверки пройдены: ${passed}`)
  if (!KEEP) rmSync(OUT, { recursive: true, force: true })
  process.exit(0)
} else {
  console.error(`❌ Пройдено ${passed}, провалено ${failures.length}:`)
  for (const failure of failures) console.error(`   • ${failure}`)
  console.error(`Артефакты сохранены в ${OUT}`)
  process.exit(1)
}
