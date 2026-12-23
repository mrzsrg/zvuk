import './style.css'
import { registerSW } from 'virtual:pwa-register'
import {
  AudioEngine,
  ConversionCancelledError,
  ConversionError,
  type ConversionStage,
} from './audio-engine'
import {
  BITRATES,
  buildOutputName,
  clamp,
  estimateOutputBytes,
  formatBytes,
  formatClock,
  formatEta,
  formatProcessingTime,
  formatTenths,
  formatTotal,
  isAudioOnlyFile,
  isSupportedMediaFile,
  parseExtension,
  stripExtension,
  type AudioFormat,
} from './format'

/* ──────────────────────────────────────────────────────────────
   Типы и константы
   ────────────────────────────────────────────────────────────── */

interface SourceMedia {
  file: File
  url: string
  name: string
  size: number
  duration: number
  hasDuration: boolean
  audioOnly: boolean
  thumbnailUrl: string | null
  previewAvailable: boolean
}

interface Settings {
  format: AudioFormat
  bitrateByFormat: Record<AudioFormat, number>
  trimEnabled: boolean
  start: number
  end: number
}

interface ConversionResult {
  file: File
  url: string
  name: string
  format: AudioFormat
  bitrate: number
  duration: number
  elapsedMs: number
  trimmed: boolean
  trimStart: number
  trimEnd: number
  size: number
}

interface Segment {
  start: number
  end: number
  duration: number
  known: boolean
}

interface MediaAnalysis {
  duration: number
  thumbnailUrl: string | null
}

type ViewName = 'pick' | 'edit' | 'progress' | 'result'

const MIN_TRIM = 0.5
const LARGE_FILE_BYTES = 350 * 1024 * 1024
const HARD_FILE_LIMIT = 1.5 * 1024 * 1024 * 1024
const INFLIGHT_KEY = 'zvuk:inflight:v1'
const PREFS_KEY = 'zvuk:prefs:v1'

const FILM_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4"/></svg>`
const WAVE_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4.5 10.5v3M8.25 7.5v9M12 4.5v15M15.75 8v8M19.5 10v4"/></svg>`
const SHARE_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3m0 0L8 7m4-4 4 4"/><path d="M6 11H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1"/></svg>`
const DOWNLOAD_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0 4.5-4.5M12 15l-4.5-4.5M4 20h16"/></svg>`

/* ──────────────────────────────────────────────────────────────
   DOM
   ────────────────────────────────────────────────────────────── */

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Не найден элемент #${id}`)
  return node as T
}

const el = {
  app: byId<HTMLDivElement>('app'),
  fileInput: byId<HTMLInputElement>('fileInput'),
  installBtn: byId<HTMLButtonElement>('installBtn'),
  installBtnLabel: byId<HTMLSpanElement>('installBtnLabel'),

  // Выбор файла
  pickView: byId<HTMLElement>('pickView'),
  crashNotice: byId<HTMLDivElement>('crashNotice'),
  crashNoticeClose: byId<HTMLButtonElement>('crashNoticeClose'),
  dropzone: byId<HTMLLabelElement>('dropzone'),

  // Редактор
  editView: byId<HTMLElement>('editView'),
  editTitle: byId<HTMLHeadingElement>('editTitle'),
  editBackBtn: byId<HTMLButtonElement>('editBackBtn'),
  sourceThumb: byId<HTMLDivElement>('sourceThumb'),
  sourceName: byId<HTMLHeadingElement>('sourceName'),
  sourceMeta: byId<HTMLParagraphElement>('sourceMeta'),
  replaceBtn: byId<HTMLButtonElement>('replaceBtn'),
  sizeWarning: byId<HTMLDivElement>('sizeWarning'),
  formatMp3: byId<HTMLButtonElement>('formatMp3'),
  formatM4a: byId<HTMLButtonElement>('formatM4a'),
  bitrateSeg: byId<HTMLDivElement>('bitrateSeg'),
  qualityHint: byId<HTMLParagraphElement>('qualityHint'),
  trimToggle: byId<HTMLInputElement>('trimToggle'),
  trimSub: byId<HTMLParagraphElement>('trimSub'),
  trimControls: byId<HTMLDivElement>('trimControls'),
  timeline: byId<HTMLDivElement>('timeline'),
  timelineFill: byId<HTMLDivElement>('timelineFill'),
  startHandle: byId<HTMLButtonElement>('startHandle'),
  endHandle: byId<HTMLButtonElement>('endHandle'),
  timelineLegendEnd: byId<HTMLSpanElement>('timelineLegendEnd'),
  startOutput: byId<HTMLOutputElement>('startOutput'),
  endOutput: byId<HTMLOutputElement>('endOutput'),
  trimRange: byId<HTMLElement>('trimRange'),
  trimReadout: byId<HTMLElement>('trimReadout'),
  previewBtn: byId<HTMLButtonElement>('previewBtn'),
  previewTitle: byId<HTMLElement>('previewTitle'),
  previewSub: byId<HTMLSpanElement>('previewSub'),
  previewAudio: byId<HTMLAudioElement>('previewAudio'),

  // Нижняя кнопка
  ctaBar: byId<HTMLDivElement>('ctaBar'),
  ctaMetaLeft: byId<HTMLSpanElement>('ctaMetaLeft'),
  ctaMetaRight: byId<HTMLSpanElement>('ctaMetaRight'),
  convertBtn: byId<HTMLButtonElement>('convertBtn'),
  convertBtnLabel: byId<HTMLSpanElement>('convertBtnLabel'),

  // Прогресс
  progressView: byId<HTMLElement>('progressView'),
  progressCard: byId<HTMLDivElement>('progressCard'),
  cancelBtn: byId<HTMLButtonElement>('cancelBtn'),
  progressRing: byId<HTMLDivElement>('progressRing'),
  progressPercent: byId<HTMLSpanElement>('progressPercent'),
  progressTitle: byId<HTMLHeadingElement>('progressTitle'),
  progressSub: byId<HTMLParagraphElement>('progressSub'),
  progressBar: byId<HTMLDivElement>('progressBar'),
  progressFill: byId<HTMLDivElement>('progressFill'),
  progressElapsed: byId<HTMLSpanElement>('progressElapsed'),
  progressEta: byId<HTMLSpanElement>('progressEta'),
  progressFormatBadge: byId<HTMLSpanElement>('progressFormatBadge'),
  progressFileName: byId<HTMLElement>('progressFileName'),
  progressDetails: byId<HTMLSpanElement>('progressDetails'),

  // Результат
  resultView: byId<HTMLElement>('resultView'),
  resultTitle: byId<HTMLHeadingElement>('resultTitle'),
  resultSub: byId<HTMLParagraphElement>('resultSub'),
  resultFormatBadge: byId<HTMLSpanElement>('resultFormatBadge'),
  resultFileName: byId<HTMLHeadingElement>('resultFileName'),
  resultMeta: byId<HTMLParagraphElement>('resultMeta'),
  playerArt: byId<HTMLDivElement>('playerArt'),
  resultPlayBtn: byId<HTMLButtonElement>('resultPlayBtn'),
  resultCurrent: byId<HTMLSpanElement>('resultCurrent'),
  resultSeek: byId<HTMLInputElement>('resultSeek'),
  resultTotal: byId<HTMLSpanElement>('resultTotal'),
  resultAudio: byId<HTMLAudioElement>('resultAudio'),
  statDuration: byId<HTMLElement>('statDuration'),
  statSize: byId<HTMLElement>('statSize'),
  statTime: byId<HTMLElement>('statTime'),
  saveBtn: byId<HTMLButtonElement>('saveBtn'),
  saveBtnIcon: byId<HTMLSpanElement>('saveBtnIcon'),
  saveBtnLabel: byId<HTMLSpanElement>('saveBtnLabel'),
  saveHint: byId<HTMLParagraphElement>('saveHint'),
  editAgainBtn: byId<HTMLButtonElement>('editAgainBtn'),
  againBtn: byId<HTMLButtonElement>('againBtn'),

  // Тост
  toast: byId<HTMLDivElement>('toast'),
  toastText: byId<HTMLSpanElement>('toastText'),
  toastAction: byId<HTMLButtonElement>('toastAction'),

  // Модальные окна
  installSheet: byId<HTMLDivElement>('installSheet'),
  installCloseIcon: byId<HTMLButtonElement>('installCloseIcon'),
  installKicker: byId<HTMLSpanElement>('installKicker'),
  installTitle: byId<HTMLHeadingElement>('installTitle'),
  installLead: byId<HTMLParagraphElement>('installLead'),
  installSteps: byId<HTMLOListElement>('installSteps'),
  installNote: byId<HTMLParagraphElement>('installNote'),
  installCloseBtn: byId<HTMLButtonElement>('installCloseBtn'),

  errorModal: byId<HTMLDivElement>('errorModal'),
  errorCloseIcon: byId<HTMLButtonElement>('errorCloseIcon'),
  errorTitle: byId<HTMLHeadingElement>('errorTitle'),
  errorMessage: byId<HTMLParagraphElement>('errorMessage'),
  errorDetails: byId<HTMLDetailsElement>('errorDetails'),
  errorLog: byId<HTMLPreElement>('errorLog'),
  errorRetryBtn: byId<HTMLButtonElement>('errorRetryBtn'),
  errorEditBtn: byId<HTMLButtonElement>('errorEditBtn'),
}

const viewNodes: Record<ViewName, HTMLElement> = {
  pick: el.pickView,
  edit: el.editView,
  progress: el.progressView,
  result: el.resultView,
}

/* ──────────────────────────────────────────────────────────────
   Состояние
   ────────────────────────────────────────────────────────────── */

const engine = new AudioEngine()

let activeView: ViewName = 'pick'
let source: SourceMedia | null = null
let result: ConversionResult | null = null
let analyzing = false
let converting = false
let sourceToken = 0

let previewPlaying = false
let drag: { pointerId: number; handle: 'start' | 'end' } | null = null
let resultSeeking = false

const settings: Settings = {
  format: 'mp3',
  bitrateByFormat: { mp3: 192, m4a: 192 },
  trimEnabled: false,
  start: 0,
  end: 0,
}

const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean }
  return window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true
}

/* ──────────────────────────────────────────────────────────────
   Тост и модальные окна
   ────────────────────────────────────────────────────────────── */

let toastTimer = 0

function hideToast(): void {
  window.clearTimeout(toastTimer)
  el.toast.classList.remove('is-visible')
}

function showToast(
  message: string,
  options: { actionLabel?: string; onAction?: () => void; duration?: number } = {},
): void {
  window.clearTimeout(toastTimer)
  el.toastText.textContent = message
  if (options.actionLabel && options.onAction) {
    const action = options.onAction
    el.toastAction.hidden = false
    el.toastAction.textContent = options.actionLabel
    el.toastAction.onclick = () => {
      hideToast()
      action()
    }
  } else {
    el.toastAction.hidden = true
    el.toastAction.onclick = null
  }
  el.toast.classList.add('is-visible')
  const duration = options.duration ?? (options.actionLabel ? 20000 : 4200)
  if (duration > 0) toastTimer = window.setTimeout(hideToast, duration)
}

const modalStack: HTMLElement[] = []
const modalCloseTimers = new WeakMap<HTMLElement, number>()
let focusedBeforeModal: HTMLElement | null = null

function openModal(backdrop: HTMLElement, focusTarget: HTMLElement | null): void {
  const pending = modalCloseTimers.get(backdrop)
  if (pending) {
    window.clearTimeout(pending)
    modalCloseTimers.delete(backdrop)
  }
  focusedBeforeModal = document.activeElement instanceof HTMLElement ? document.activeElement : null
  backdrop.hidden = false
  document.documentElement.classList.add('modal-open')
  if (!modalStack.includes(backdrop)) modalStack.push(backdrop)
  window.requestAnimationFrame(() => {
    backdrop.classList.add('is-open')
    focusTarget?.focus({ preventScroll: true })
  })
}

function closeModal(backdrop: HTMLElement, restoreFocus = true): void {
  if (backdrop.hidden) return
  backdrop.classList.remove('is-open')
  const index = modalStack.indexOf(backdrop)
  if (index >= 0) modalStack.splice(index, 1)
  const previous = focusedBeforeModal
  const timer = window.setTimeout(() => {
    modalCloseTimers.delete(backdrop)
    if (!backdrop.classList.contains('is-open')) backdrop.hidden = true
    if (modalStack.length === 0) document.documentElement.classList.remove('modal-open')
    if (restoreFocus && previous && document.contains(previous)) {
      previous.focus({ preventScroll: true })
    }
  }, 280)
  modalCloseTimers.set(backdrop, timer)
}

let retryAction: (() => void) | null = null

function showErrorDialog(options: {
  title?: string
  message: string
  logs?: string[]
  retry?: () => void
}): void {
  el.errorTitle.textContent = options.title ?? 'Не получилось конвертировать'
  el.errorMessage.textContent = options.message
  if (options.logs && options.logs.length > 0) {
    el.errorDetails.hidden = false
    el.errorDetails.open = false
    el.errorLog.textContent = options.logs.join('\n')
  } else {
    el.errorDetails.hidden = true
    el.errorLog.textContent = ''
  }
  retryAction = options.retry ?? null
  el.errorRetryBtn.hidden = !options.retry
  el.errorEditBtn.hidden = !options.retry
  openModal(el.errorModal, options.retry ? el.errorRetryBtn : el.errorCloseIcon)
}

function dismissErrorDialog(): void {
  const wasOpen = !el.errorModal.hidden
  closeModal(el.errorModal, false)
  retryAction = null
  if (wasOpen && activeView === 'progress') showView('edit', { focus: false })
}

/* ──────────────────────────────────────────────────────────────
   Переключение экранов
   ────────────────────────────────────────────────────────────── */

function showView(view: ViewName, options: { focus?: boolean } = {}): void {
  activeView = view
  for (const key of Object.keys(viewNodes) as ViewName[]) {
    viewNodes[key].hidden = key !== view
  }
  const hasCta = view === 'edit'
  el.ctaBar.hidden = !hasCta
  el.app.classList.toggle('has-cta', hasCta)
  el.toast.classList.toggle('is-raised', hasCta)
  window.scrollTo(0, 0)
  if (hasCta) updateCta()
  if (options.focus) {
    const target = view === 'edit' ? el.editTitle : view === 'result' ? el.resultTitle : null
    if (target) window.requestAnimationFrame(() => target.focus({ preventScroll: true }))
  }
}

/* ──────────────────────────────────────────────────────────────
   Настройки: формат, битрейт, фрагмент
   ────────────────────────────────────────────────────────────── */

function currentSegment(): Segment {
  if (!source || !source.hasDuration || source.duration <= 0) {
    return { start: 0, end: 0, duration: 0, known: false }
  }
  if (settings.trimEnabled) {
    return {
      start: settings.start,
      end: settings.end,
      duration: Math.max(0, settings.end - settings.start),
      known: true,
    }
  }
  return { start: 0, end: source.duration, duration: source.duration, known: true }
}

function canTrimSource(): boolean {
  return !!source && source.hasDuration && source.duration > MIN_TRIM + 0.05
}

function savePreferences(): void {
  try {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ format: settings.format, bitrateByFormat: settings.bitrateByFormat }),
    )
  } catch {
    /* приватный режим Safari может запрещать localStorage */
  }
}

function loadPreferences(): void {
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Partial<Settings>
    if (parsed.format === 'mp3' || parsed.format === 'm4a') settings.format = parsed.format
    for (const format of ['mp3', 'm4a'] as const) {
      const value = parsed.bitrateByFormat?.[format]
      if (typeof value === 'number' && BITRATES[format].includes(value)) {
        settings.bitrateByFormat[format] = value
      }
    }
  } catch {
    /* некорректные сохранённые настройки игнорируем */
  }
}

function renderBitrates(): void {
  const list = BITRATES[settings.format]
  const selected = settings.bitrateByFormat[settings.format]
  el.bitrateSeg.innerHTML = list
    .map(
      (bitrate) =>
        `<button class="seg-btn" type="button" role="radio" aria-checked="${bitrate === selected}" tabindex="${bitrate === selected ? '0' : '-1'}" data-bitrate="${bitrate}" aria-label="${bitrate} килобит в секунду">${bitrate}</button>`,
    )
    .join('')
}

function selectFormat(format: AudioFormat): void {
  if (settings.format === format) return
  settings.format = format
  savePreferences()
  renderEdit()
  updateCta()
}

function selectBitrate(bitrate: number): void {
  if (!BITRATES[settings.format].includes(bitrate)) return
  if (settings.bitrateByFormat[settings.format] === bitrate) return
  settings.bitrateByFormat[settings.format] = bitrate
  savePreferences()
  renderEdit()
  updateCta()
}

function setTimeOutput(node: HTMLOutputElement, seconds: number | null): void {
  if (seconds === null) {
    node.textContent = '--:--.-'
    node.classList.remove('is-long')
    return
  }
  node.textContent = formatTenths(seconds)
  node.classList.toggle('is-long', node.textContent.length > 7)
}

function applyHandleDelta(handle: 'start' | 'end', delta: number): void {
  if (!source || !canTrimSource() || !settings.trimEnabled) return
  const duration = source.duration
  if (handle === 'start') {
    const maxStart = Math.max(0, Math.min(duration - MIN_TRIM, settings.end - MIN_TRIM))
    settings.start = clamp(Math.round((settings.start + delta) * 10) / 10, 0, maxStart)
  } else {
    const minEnd = Math.min(duration, settings.start + MIN_TRIM)
    settings.end = clamp(Math.round((settings.end + delta) * 10) / 10, minEnd, duration)
  }
  renderEdit()
  updateCta()
}

function updateTrimBoundary(handle: 'start' | 'end', fraction: number): void {
  if (!source || !canTrimSource() || !settings.trimEnabled) return
  const duration = source.duration
  const raw = clamp(fraction, 0, 1) * duration
  const value = Math.round(raw * 10) / 10

  if (handle === 'start') {
    const maxStart = Math.max(0, Math.min(duration - MIN_TRIM, settings.end - MIN_TRIM))
    settings.start = clamp(value, 0, maxStart)
  } else {
    const minEnd = Math.min(duration, settings.start + MIN_TRIM)
    const next = raw >= duration - 0.049 ? duration : value
    settings.end = clamp(next, minEnd, duration)
  }
  renderEdit()
  updateCta()
}

/* ──────────────────────────────────────────────────────────────
   Отрисовка редактора
   ────────────────────────────────────────────────────────────── */

function renderSource(): void {
  if (!source) return
  el.sourceName.textContent = source.name
  const parts: string[] = []
  const ext = parseExtension(source.name)
  if (ext) {
    parts.push(ext.toUpperCase())
  } else {
    parts.push(source.audioOnly ? 'АУДИО' : 'ВИДЕО')
  }
  parts.push(formatBytes(source.size))
  if (analyzing && !source.hasDuration) parts.push('определяем длительность…')
  else if (source.hasDuration) parts.push(formatTotal(source.duration))
  el.sourceMeta.textContent = parts.join(' · ')

  el.sourceThumb.replaceChildren()
  if (source.thumbnailUrl) {
    const image = document.createElement('img')
    image.alt = ''
    image.src = source.thumbnailUrl
    el.sourceThumb.append(image)
  } else {
    el.sourceThumb.innerHTML = source.audioOnly ? WAVE_ICON_SVG : FILM_ICON_SVG
  }
}

function renderEdit(): void {
  const format = settings.format
  el.formatMp3.setAttribute('aria-checked', String(format === 'mp3'))
  el.formatM4a.setAttribute('aria-checked', String(format === 'm4a'))
  el.formatMp3.tabIndex = format === 'mp3' ? 0 : -1
  el.formatM4a.tabIndex = format === 'm4a' ? 0 : -1
  renderBitrates()

  const hasDuration = !!source && source.hasDuration && source.duration > 0
  const tooShort = hasDuration && !!source && source.duration <= MIN_TRIM + 0.05
  const trimInteractive = hasDuration && !tooShort && !analyzing
  const trimActive = settings.trimEnabled && trimInteractive
  if (settings.trimEnabled && !trimActive) settings.trimEnabled = false

  const bitrate = settings.bitrateByFormat[format]
  const segment = currentSegment()
  if (segment.known && segment.duration > 0) {
    el.qualityHint.textContent = `${bitrate} кбит/с · примерно ${formatBytes(estimateOutputBytes(bitrate, segment.duration))}`
  } else if (analyzing) {
    el.qualityHint.textContent = `${bitrate} кбит/с · оцениваем размер…`
  } else {
    el.qualityHint.textContent = `${bitrate} кбит/с · размер зависит от длительности`
  }

  // Обрезка
  el.trimToggle.checked = trimActive
  el.trimToggle.disabled = !trimInteractive
  el.trimControls.classList.toggle('is-off', !trimActive)
  el.timeline.classList.toggle('is-off', !trimActive)
  el.startHandle.disabled = !trimActive
  el.endHandle.disabled = !trimActive

  if (analyzing) {
    el.trimSub.textContent = 'Определяем длительность файла…'
  } else if (!hasDuration) {
    el.trimSub.textContent = 'Длительность не определилась — обработаем файл целиком'
  } else if (tooShort) {
    el.trimSub.textContent = 'Файл слишком короткий — обработаем целиком'
  } else if (trimActive) {
    el.trimSub.textContent = 'Потяните ползунки за начало и конец фрагмента'
  } else {
    el.trimSub.textContent = `Весь файл целиком — ${formatTotal(source?.duration ?? 0)}`
  }

  if (hasDuration && source) {
    const duration = source.duration
    const start = trimActive ? settings.start : 0
    const end = trimActive ? settings.end : duration
    const startPct = clamp(start / duration, 0, 1)
    const endPct = clamp(end / duration, 0, 1)

    el.timelineFill.style.left = `calc(14px + (100% - 28px) * ${startPct})`
    el.timelineFill.style.right = `calc(14px + (100% - 28px) * ${1 - endPct})`
    el.startHandle.style.left = `calc(14px + (100% - 28px) * ${startPct})`
    el.endHandle.style.left = `calc(14px + (100% - 28px) * ${endPct})`
    el.timelineLegendEnd.textContent = formatTotal(duration)

    setTimeOutput(el.startOutput, start)
    setTimeOutput(el.endOutput, end)

    el.startHandle.setAttribute('aria-valuemin', '0')
    el.startHandle.setAttribute('aria-valuemax', String(Math.max(0, end - MIN_TRIM)))
    el.startHandle.setAttribute('aria-valuenow', String(start))
    el.startHandle.setAttribute('aria-valuetext', formatTenths(start))
    el.endHandle.setAttribute('aria-valuemin', String(Math.min(duration, start + MIN_TRIM)))
    el.endHandle.setAttribute('aria-valuemax', String(duration))
    el.endHandle.setAttribute('aria-valuenow', String(end))
    el.endHandle.setAttribute('aria-valuetext', formatTenths(end))
  } else {
    el.timelineFill.style.left = '14px'
    el.timelineFill.style.right = '14px'
    el.startHandle.style.left = '14px'
    el.endHandle.style.left = 'calc(100% - 14px)'
    el.timelineLegendEnd.textContent = '--:--'
    setTimeOutput(el.startOutput, null)
    setTimeOutput(el.endOutput, null)
  }

  for (const button of el.editView.querySelectorAll<HTMLButtonElement>('.step-btn')) {
    const bound = button.dataset.bound as 'start' | 'end'
    const delta = Number(button.dataset.delta)
    if (!trimActive || !source) {
      button.disabled = true
      continue
    }
    if (bound === 'start') {
      button.disabled =
        delta < 0
          ? settings.start <= 0.001
          : settings.start >= settings.end - MIN_TRIM - 0.001
    } else {
      button.disabled =
        delta < 0
          ? settings.end <= settings.start + MIN_TRIM + 0.001
          : settings.end >= source.duration - 0.001
    }
  }

  if (segment.known) {
    el.trimReadout.textContent = formatTenths(segment.duration)
    el.trimRange.textContent = trimActive
      ? `${formatTenths(settings.start)} – ${formatTenths(settings.end)}`
      : 'весь файл'
  } else {
    el.trimReadout.textContent = analyzing ? '…' : '—'
    el.trimRange.textContent = analyzing ? 'определяем длительность' : 'длительность неизвестна'
  }

  updatePreviewUi()
}

function updateCta(): void {
  if (activeView !== 'edit') return
  if (!source) {
    el.convertBtn.disabled = true
    el.convertBtnLabel.textContent = 'Выберите файл'
    el.ctaMetaLeft.textContent = 'Файл не выбран'
    el.ctaMetaRight.textContent = ''
    return
  }
  if (analyzing) {
    el.convertBtn.disabled = true
    el.convertBtnLabel.textContent = 'Анализируем файл…'
    el.ctaMetaLeft.textContent = 'Определяем длительность'
    el.ctaMetaRight.textContent = ''
    return
  }
  const format = settings.format
  const bitrate = settings.bitrateByFormat[format]
  const segment = currentSegment()
  el.convertBtn.disabled = converting
  el.convertBtnLabel.textContent = `Сделать ${format.toUpperCase()}`
  el.ctaMetaLeft.textContent = `${format.toUpperCase()} · ${bitrate} кбит/с`
  if (segment.known && segment.duration > 0) {
    el.ctaMetaRight.textContent = `≈ ${formatBytes(estimateOutputBytes(bitrate, segment.duration))}`
  } else {
    el.ctaMetaRight.textContent = 'размер зависит от длины'
  }
}

/* ──────────────────────────────────────────────────────────────
   Прослушивание исходника
   ────────────────────────────────────────────────────────────── */

function updatePreviewUi(): void {
  const available = !!source && source.previewAvailable && !analyzing
  el.previewBtn.disabled = !available
  el.previewBtn.classList.toggle('is-playing', previewPlaying)
  el.previewTitle.textContent = previewPlaying ? 'Пауза' : 'Прослушать'
  el.previewBtn.setAttribute(
    'aria-label',
    previewPlaying ? 'Остановить прослушивание' : 'Прослушать выбранный фрагмент',
  )

  if (!available) {
    el.previewSub.textContent = analyzing ? 'готовим звук…' : 'недоступно для этого файла'
    return
  }

  const segment = currentSegment()
  if (!previewPlaying) {
    el.previewSub.textContent = segment.known
      ? `00:00 / ${formatTenths(segment.duration)}`
      : '00:00 / --:--'
    return
  }

  if (segment.known) {
    const position = clamp((el.previewAudio.currentTime || 0) - segment.start, 0, segment.duration)
    el.previewSub.textContent = `${formatClock(position)} / ${formatTenths(segment.duration)}`
  } else {
    el.previewSub.textContent = `${formatClock(el.previewAudio.currentTime || 0)} / --:--`
  }
}

function stopPreview(resetToStart = true): void {
  if (!el.previewAudio.paused) el.previewAudio.pause()
  previewPlaying = false
  el.previewBtn.classList.remove('is-playing')
  if (resetToStart && source) {
    const segment = currentSegment()
    if (segment.known) {
      try {
        el.previewAudio.currentTime = segment.start
      } catch {
        /* метаданные ещё не готовы */
      }
    } else {
      try {
        el.previewAudio.currentTime = 0
      } catch {
        /* метаданные ещё не готовы */
      }
    }
  }
  updatePreviewUi()
}

async function togglePreview(): Promise<void> {
  if (!source || !source.previewAvailable || el.previewBtn.disabled) return

  if (previewPlaying) {
    stopPreview(true)
    return
  }

  const segment = currentSegment()
  const start = segment.known ? segment.start : 0
  const end = segment.known ? segment.end : Number.POSITIVE_INFINITY

  previewPlaying = true
  updatePreviewUi()
  try {
    // Если метаданные ещё не загрузились, play() начнёт с нуля — дождёмся их,
    // чтобы фрагмент зазвучал с выбранного начала, а не с начала файла.
    if (el.previewAudio.readyState < 1) {
      await waitForMediaEvent(el.previewAudio, 'loadedmetadata', 4000).catch(() => {})
    }
    if (!previewPlaying) return
    if (el.previewAudio.readyState >= 1) {
      const current = el.previewAudio.currentTime
      if (current < start - 0.02 || current >= end - 0.03) el.previewAudio.currentTime = start
    }
    await el.previewAudio.play()
  } catch {
    previewPlaying = false
    updatePreviewUi()
    showToast('Не удалось включить звук. Проверьте громкость и попробуйте ещё раз.', {
      duration: 5000,
    })
  }
}

function adoptDurationFromPreview(): void {
  if (!source || source.hasDuration) return
  const duration = el.previewAudio.duration
  if (Number.isFinite(duration) && duration > 0) {
    source.duration = duration
    source.hasDuration = true
    if (!settings.trimEnabled) {
      settings.start = 0
      settings.end = duration
    }
    renderSource()
    renderEdit()
    updateCta()
  }
}

/* ──────────────────────────────────────────────────────────────
   Анализ файла: длительность и обложка
   ────────────────────────────────────────────────────────────── */

let mediaSandbox: HTMLDivElement | null = null
function getMediaSandbox(): HTMLDivElement {
  if (!mediaSandbox) {
    mediaSandbox = document.createElement('div')
    mediaSandbox.className = 'media-sandbox'
    mediaSandbox.setAttribute('aria-hidden', 'true')
    document.body.append(mediaSandbox)
  }
  return mediaSandbox
}

function waitForMediaEvent(media: HTMLMediaElement, eventName: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (eventName === 'loadedmetadata' && media.readyState >= 1) return resolve()
    if (eventName === 'loadeddata' && media.readyState >= 2) return resolve()

    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      media.removeEventListener(eventName, onSuccess)
      media.removeEventListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onSuccess = (): void => finish()
    const onError = (): void => finish(new Error('media error'))
    const timer = window.setTimeout(() => finish(new Error('timeout')), timeoutMs)
    media.addEventListener(eventName, onSuccess)
    media.addEventListener('error', onError)
  })
}

function probeAudioDuration(url: string): Promise<number> {
  return new Promise((resolve) => {
    const audio = document.createElement('audio')
    audio.preload = 'metadata'
    audio.src = url
    getMediaSandbox().append(audio)

    let settled = false
    const finish = (duration: number): void => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      audio.removeEventListener('loadedmetadata', onLoaded)
      audio.removeEventListener('error', onError)
      audio.removeAttribute('src')
      audio.remove()
      resolve(duration)
    }
    const onLoaded = (): void => {
      const duration = audio.duration
      finish(Number.isFinite(duration) && duration > 0 ? duration : 0)
    }
    const onError = (): void => finish(0)
    const timer = window.setTimeout(() => finish(0), 4000)
    audio.addEventListener('loadedmetadata', onLoaded, { once: true })
    audio.addEventListener('error', onError, { once: true })
    audio.load()
  })
}

async function captureThumbnail(video: HTMLVideoElement, duration: number): Promise<string | null> {
  try {
    if (video.readyState < 2) await waitForMediaEvent(video, 'loadeddata', 2500)

    let target = 0
    if (duration > 0.2) {
      target = Math.min(1.2, Math.max(0.1, duration * 0.1), Math.max(0.05, duration - 0.05))
    }
    if (target > 0.01 && Math.abs(video.currentTime - target) > 0.02) {
      const seeked = waitForMediaEvent(video, 'seeked', 2500)
      video.currentTime = target
      await seeked
    }

    const width = video.videoWidth || 0
    const height = video.videoHeight || 0
    if (!width || !height) return null

    const side = Math.min(width, height)
    const canvas = document.createElement('canvas')
    canvas.width = 360
    canvas.height = 360
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(
      video,
      (width - side) / 2,
      (height - side) / 2,
      side,
      side,
      0,
      0,
      360,
      360,
    )

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.78))
    if (blob) return URL.createObjectURL(blob)
    return canvas.toDataURL('image/jpeg', 0.74)
  } catch {
    return null
  }
}

async function analyzeVideo(url: string): Promise<MediaAnalysis> {
  const video = document.createElement('video')
  video.preload = 'metadata'
  video.muted = true
  video.playsInline = true
  video.setAttribute('playsinline', '')
  video.setAttribute('webkit-playsinline', '')
  video.src = url
  getMediaSandbox().append(video)

  let duration = 0
  let thumbnailUrl: string | null = null
  try {
    await waitForMediaEvent(video, 'loadedmetadata', 4500)
    if (Number.isFinite(video.duration) && video.duration > 0) duration = video.duration
  } catch {
    /* не смогли прочитать метаданные — попробуем хотя бы кадр */
  }

  if (video.readyState >= 1 && video.videoWidth > 0) {
    thumbnailUrl = await captureThumbnail(video, duration)
  }

  try {
    video.pause()
  } catch {
    /* noop */
  }
  video.removeAttribute('src')
  try {
    video.load()
  } catch {
    /* noop */
  }
  video.remove()

  return { duration, thumbnailUrl }
}

async function analyzeMedia(file: File, url: string, audioOnly: boolean): Promise<MediaAnalysis> {
  if (audioOnly) {
    const duration = await probeAudioDuration(url)
    return { duration, thumbnailUrl: null }
  }
  const analysis = await analyzeVideo(url)
  if (analysis.duration === 0 && file.type.toLowerCase().startsWith('audio/')) {
    analysis.duration = await probeAudioDuration(url)
  }
  return analysis
}

/* ──────────────────────────────────────────────────────────────
   Жизненный цикл исходника и результата
   ────────────────────────────────────────────────────────────── */

function configurePreviewAudio(): void {
  if (!el.previewAudio.paused) el.previewAudio.pause()
  previewPlaying = false
  el.previewBtn.classList.remove('is-playing')
  el.previewAudio.removeAttribute('src')
  try {
    el.previewAudio.load()
  } catch {
    /* noop */
  }
  if (!source) return
  source.previewAvailable = true
  el.previewAudio.src = source.url
  try {
    el.previewAudio.load()
  } catch {
    /* noop */
  }
}

function disposeSource(): void {
  stopPreview(false)
  sourceToken += 1
  el.previewAudio.removeAttribute('src')
  try {
    el.previewAudio.load()
  } catch {
    /* noop */
  }
  if (source) {
    URL.revokeObjectURL(source.url)
    if (source.thumbnailUrl) URL.revokeObjectURL(source.thumbnailUrl)
  }
  source = null
  analyzing = false
}

function disposeResult(): void {
  if (el.resultAudio.hasAttribute('src')) {
    el.resultAudio.pause()
    el.resultAudio.removeAttribute('src')
    try {
      el.resultAudio.load()
    } catch {
      /* noop */
    }
  }
  el.resultPlayBtn.classList.remove('is-playing')
  if (result) {
    URL.revokeObjectURL(result.url)
    result = null
  }
  resultSeeking = false
}

async function handleFile(file: File): Promise<void> {
  if (!isSupportedMediaFile(file)) {
    showToast('Этот тип файла не поддерживается. Выберите видео или аудиофайл.', { duration: 5500 })
    return
  }
  if (file.size === 0) {
    showToast('Файл пустой. Выберите другой.', { duration: 4500 })
    return
  }
  if (file.size > HARD_FILE_LIMIT) {
    showToast(
      'Файл больше 1,5 ГБ — iPhone вряд ли сможет обработать его в браузере. Выберите файл поменьше.',
      { duration: 6500 },
    )
    return
  }

  hideToast()
  closeModal(el.installSheet, false)
  disposeResult()
  disposeSource()

  const url = URL.createObjectURL(file)
  source = {
    file,
    url,
    name: file.name || 'video',
    size: file.size,
    duration: 0,
    hasDuration: false,
    audioOnly: isAudioOnlyFile(file),
    thumbnailUrl: null,
    previewAvailable: true,
  }
  const token = sourceToken
  analyzing = true
  settings.trimEnabled = false
  settings.start = 0
  settings.end = 0
  el.sizeWarning.hidden = file.size <= LARGE_FILE_BYTES
  configurePreviewAudio()
  renderSource()
  renderEdit()
  updateCta()
  showView('edit', { focus: true })

  let analysis: MediaAnalysis = { duration: 0, thumbnailUrl: null }
  try {
    analysis = await analyzeMedia(file, url, source.audioOnly)
  } catch {
    analysis = { duration: 0, thumbnailUrl: null }
  }

  if (token !== sourceToken || !source) {
    if (analysis.thumbnailUrl) URL.revokeObjectURL(analysis.thumbnailUrl)
    return
  }

  if (analysis.thumbnailUrl) {
    if (source.thumbnailUrl) URL.revokeObjectURL(source.thumbnailUrl)
    source.thumbnailUrl = analysis.thumbnailUrl
  }
  if (analysis.duration > 0 && !source.hasDuration) {
    source.duration = analysis.duration
    source.hasDuration = true
    settings.start = 0
    settings.end = source.duration
  }
  analyzing = false
  renderSource()
  renderEdit()
  updateCta()
}

function resetToPick(): void {
  hideToast()
  stopPreview(false)
  disposeResult()
  disposeSource()
  settings.trimEnabled = false
  settings.start = 0
  settings.end = 0
  showView('pick')
}

/* ──────────────────────────────────────────────────────────────
   Прогресс конвертации
   ────────────────────────────────────────────────────────────── */

let progressStart = 0
let progressStage: ConversionStage = 'loading'
let progressRatio = 0
let progressTimer = 0

function updateProgressTimer(): void {
  const elapsedSeconds = Math.max(0, (performance.now() - progressStart) / 1000)
  el.progressElapsed.textContent = `прошло ${formatTotal(elapsedSeconds)}`

  let eta: string
  if (progressStage === 'loading') eta = 'загружаем…'
  else if (progressStage === 'reading') eta = 'читаем файл…'
  else if (progressStage === 'finishing') eta = 'почти готово'
  else if (progressRatio > 0.015) {
    const remaining = (elapsedSeconds * (1 - progressRatio)) / progressRatio
    eta = `осталось ${formatEta(remaining)}`
  } else eta = 'оцениваем…'
  el.progressEta.textContent = eta
}

function setProgressPercent(percent: number, ratioForRing: number): void {
  const safePercent = clamp(Math.round(percent), 0, 100)
  el.progressPercent.textContent = String(safePercent)
  el.progressRing.style.setProperty('--p', String(clamp(ratioForRing, 0, 1) * 100))
  el.progressFill.style.width = `${clamp(ratioForRing, 0, 1) * 100}%`
  el.progressBar.setAttribute('aria-valuenow', String(safePercent))
}

function setProgressStage(
  stage: ConversionStage,
  info: { format: AudioFormat; bitrate: number; trimActive: boolean; segment: Segment },
): void {
  progressStage = stage
  el.progressCard.dataset.stage = stage
  const formatLabel = info.format.toUpperCase()

  if (stage === 'loading') {
    el.progressTitle.textContent = 'Готовим конвертер'
    el.progressSub.textContent = 'Загружаем аудиодвижок. Обычно это занимает пару секунд.'
    el.progressBar.classList.add('is-indeterminate')
    progressRatio = 0
    setProgressPercent(0, 0)
  } else if (stage === 'reading') {
    el.progressTitle.textContent = 'Читаем файл'
    el.progressSub.textContent = 'Переносим видео в память устройства — это может занять несколько секунд.'
    el.progressBar.classList.add('is-indeterminate')
    setProgressPercent(0, 0)
  } else if (stage === 'converting') {
    el.progressTitle.textContent = `Конвертируем в ${formatLabel}`
    el.progressSub.textContent = info.trimActive
      ? `Фрагмент ${formatTenths(info.segment.start)} – ${formatTenths(info.segment.end)} · ${info.bitrate} кбит/с`
      : `Весь файл · ${info.bitrate} кбит/с`
    el.progressBar.classList.remove('is-indeterminate')
    progressRatio = 0
    setProgressPercent(0, 0)
  } else {
    el.progressTitle.textContent = 'Финализируем файл'
    el.progressSub.textContent = 'Дописываем метаданные и готовим плеер.'
    el.progressBar.classList.remove('is-indeterminate')
    setProgressPercent(100, 1)
  }
  updateProgressTimer()
}

function updateProgressFromEngine(ratio: number): void {
  if (progressStage !== 'converting') return
  progressRatio = Math.max(progressRatio, clamp(ratio, 0, 0.99))
  el.progressBar.classList.remove('is-indeterminate')
  setProgressPercent(progressRatio * 100, progressRatio)
  updateProgressTimer()
}

/* ──────────────────────────────────────────────────────────────
   Конвертация
   ────────────────────────────────────────────────────────────── */

async function startConversion(): Promise<void> {
  if (!source || converting || analyzing || engine.busy) return

  const currentSource = source
  const format = settings.format
  const bitrate = settings.bitrateByFormat[format]
  const trimActive = settings.trimEnabled && canTrimSource()
  const segment = currentSegment()
  const expected = segment.known ? segment.duration : null
  const trimForName = trimActive ? { start: settings.start, end: settings.end } : null
  const outputName = buildOutputName(currentSource.name, format, trimForName)
  const title = stripExtension(currentSource.name).trim() || 'audio'

  stopPreview(false)
  disposeResult()
  converting = true

  progressStart = performance.now()
  progressStage = 'loading'
  progressRatio = 0

  el.progressFormatBadge.textContent = format.toUpperCase()
  el.progressFileName.textContent = currentSource.name
  const trimDescription = trimActive
    ? `${formatTenths(segment.start)}–${formatTenths(segment.end)} · ${formatTenths(segment.duration)}`
    : segment.known
      ? `весь файл · ${formatTenths(segment.duration)}`
      : 'весь файл'
  el.progressDetails.textContent = `${bitrate} кбит/с · ${trimDescription}`

  showView('progress')
  setProgressStage('loading', { format, bitrate, trimActive, segment })
  progressTimer = window.setInterval(updateProgressTimer, 200)

  try {
    localStorage.setItem(INFLIGHT_KEY, JSON.stringify({ at: Date.now(), name: currentSource.name }))
  } catch {
    /* без localStorage просто не покажем уведомление о прерванной конвертации */
  }

  try {
    const output = await engine.convert({
      file: currentSource.file,
      format,
      bitrate,
      start: trimActive ? segment.start : 0,
      expectedDuration: expected,
      trimEnabled: trimActive,
      title,
      onStage: (stage) => {
        if (converting) setProgressStage(stage, { format, bitrate, trimActive, segment })
      },
      onProgress: (ratio) => {
        if (converting) updateProgressFromEngine(ratio)
      },
    })

    if (!converting || !source) return
    const elapsedMs = performance.now() - progressStart
    setProgressPercent(100, 1)

    const blob = new Blob([output.data as unknown as BlobPart], { type: output.mime })
    const outputFile = new File([blob], outputName, {
      type: output.mime,
      lastModified: Date.now(),
    })
    const outputUrl = URL.createObjectURL(blob)

    result = {
      file: outputFile,
      url: outputUrl,
      name: outputName,
      format,
      bitrate,
      duration: expected ?? 0,
      elapsedMs,
      trimmed: trimActive,
      trimStart: trimActive ? segment.start : 0,
      trimEnd: trimActive ? segment.end : expected ?? 0,
      size: outputFile.size,
    }
    converting = false
    showView('result', { focus: true })
    renderResult()
  } catch (error) {
    converting = false
    if (error instanceof ConversionCancelledError) {
      showView('edit', { focus: false })
      showToast('Конвертация отменена')
    } else {
      const failure =
        error instanceof ConversionError
          ? error
          : new ConversionError('unknown', 'Что-то пошло не так во время обработки. Попробуйте ещё раз.')
      showErrorDialog({
        title: 'Не получилось конвертировать',
        message: failure.message,
        logs: failure.logs,
        retry: () => {
          void startConversion()
        },
      })
    }
  } finally {
    window.clearInterval(progressTimer)
    el.cancelBtn.disabled = false
    el.cancelBtn.textContent = 'Отмена'
    try {
      localStorage.removeItem(INFLIGHT_KEY)
    } catch {
      /* noop */
    }
    converting = false
    if (activeView === 'edit') updateCta()
  }
}

function cancelConversion(): void {
  if (!converting) return
  el.cancelBtn.disabled = true
  el.cancelBtn.textContent = 'Отмена…'
  engine.cancel()
}

/* ──────────────────────────────────────────────────────────────
   Результат и сохранение
   ────────────────────────────────────────────────────────────── */

function resultSubtitle(item: ConversionResult): string {
  return item.trimmed
    ? `Фрагмент ${formatTenths(item.trimStart)} – ${formatTenths(item.trimEnd)}`
    : 'Весь файл целиком'
}

function updateResultDurationUi(duration: number): void {
  if (!result) return
  const known = Number.isFinite(duration) && duration > 0
  el.statDuration.textContent = known ? formatTenths(duration) : '—'
  el.resultTotal.textContent = known ? formatTotal(duration) : '--:--'
  el.resultSeek.max = String(known ? duration : 100)
  el.resultSeek.disabled = !known
  const current = known ? clamp(el.resultAudio.currentTime || 0, 0, duration) : 0
  updateResultSeekUi(current, known ? duration : 0, false)
}

function updateResultSeekUi(current: number, duration: number, updateSlider = true): void {
  const position = Number.isFinite(current) ? Math.max(0, current) : 0
  const total = Number.isFinite(duration) && duration > 0 ? duration : 0
  const pct = total > 0 ? clamp(position / total, 0, 1) * 100 : 0
  if (updateSlider && !resultSeeking) el.resultSeek.value = String(Math.min(position, total || 0))
  el.resultSeek.style.setProperty('--val', `${pct}%`)
  el.resultCurrent.textContent = formatClock(position)
}

function supportsFileShare(file: File): boolean {
  if (!isIOS) return false
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false
  try {
    return navigator.canShare({ files: [file] })
  } catch {
    return false
  }
}

function configureSaveUi(item: ConversionResult): void {
  const share = supportsFileShare(item.file)
  el.saveBtnIcon.innerHTML = share ? SHARE_ICON_SVG : DOWNLOAD_ICON_SVG
  el.saveBtnLabel.textContent = share ? 'Сохранить в Файлы' : 'Скачать файл'
  if (share) {
    el.saveHint.textContent = 'Откроется меню iOS — выберите «Сохранить в Файлы».'
  } else if (isIOS) {
    el.saveHint.textContent = 'Файл скачается в приложение «Файлы», папка «Загрузки».'
  } else {
    el.saveHint.textContent = 'Файл сохранится в папку загрузок браузера.'
  }
}

function renderResult(): void {
  if (!result) return
  const item = result
  const formatLabel = item.format.toUpperCase()

  el.resultTitle.textContent = 'Звук собран'
  el.resultSub.textContent = resultSubtitle(item)
  el.resultFormatBadge.textContent = formatLabel
  el.resultFileName.textContent = item.name
  el.resultMeta.textContent = `${item.bitrate} кбит/с · ${formatBytes(item.size)}`
  el.statSize.textContent = formatBytes(item.size)
  el.statTime.textContent = formatProcessingTime(item.elapsedMs)

  el.playerArt.replaceChildren()
  el.playerArt.classList.remove('has-image')
  if (source?.thumbnailUrl) {
    const image = document.createElement('img')
    image.alt = ''
    image.src = source.thumbnailUrl
    el.playerArt.append(image)
    el.playerArt.classList.add('has-image')
  } else {
    el.playerArt.innerHTML = WAVE_ICON_SVG
  }

  el.resultAudio.pause()
  el.resultAudio.src = item.url
  el.resultAudio.load()
  el.resultPlayBtn.classList.remove('is-playing')
  el.resultPlayBtn.setAttribute('aria-label', 'Воспроизвести результат')

  const known = item.duration > 0
  el.resultSeek.value = '0'
  el.resultSeek.max = String(known ? item.duration : 100)
  el.resultSeek.disabled = !known
  el.resultSeek.style.setProperty('--val', '0%')
  el.resultCurrent.textContent = '00:00'
  el.statDuration.textContent = known ? formatTenths(item.duration) : '—'
  el.resultTotal.textContent = known ? formatTotal(item.duration) : '--:--'

  configureSaveUi(item)
}

async function toggleResultPlayback(): Promise<void> {
  if (!result) return
  stopPreview(false)
  const audio = el.resultAudio
  if (audio.paused) {
    try {
      if (audio.ended) audio.currentTime = 0
      await audio.play()
    } catch {
      showToast('Не удалось включить воспроизведение. Файл всё равно можно сохранить.', {
        duration: 5000,
      })
    }
  } else {
    audio.pause()
  }
}

function fallbackDownload(item: ConversionResult): void {
  const anchor = document.createElement('a')
  anchor.href = item.url
  anchor.download = item.name
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.append(anchor)
  anchor.click()
  window.setTimeout(() => anchor.remove(), 1000)
}

async function handleSave(): Promise<void> {
  if (!result) return
  const item = result

  if (supportsFileShare(item.file)) {
    try {
      await navigator.share({ files: [item.file], title: item.name })
      return
    } catch (error) {
      const name = error instanceof DOMException ? error.name : ''
      if (name === 'AbortError') return
      fallbackDownload(item)
      showToast('Не удалось открыть меню «Поделиться» — файл скачивается.', { duration: 5000 })
      return
    }
  }

  fallbackDownload(item)
  showToast(
    isIOS
      ? 'Файл скачивается. Ищите его в «Файлы» → «Загрузки».'
      : 'Файл сохраняется в папку загрузок браузера.',
  )
}

/* ──────────────────────────────────────────────────────────────
   Установка на iPhone
   ────────────────────────────────────────────────────────────── */

function refreshInstallButton(): void {
  if (isStandalone()) {
    el.installBtnLabel.textContent = 'Офлайн'
    el.installBtn.classList.add('is-installed')
    el.installBtn.setAttribute('aria-label', 'Приложение установлено на экран «Домой»')
  } else if (isIOS) {
    el.installBtnLabel.textContent = 'На iPhone'
  } else {
    el.installBtnLabel.textContent = 'Установка'
  }
}

function openInstallSheet(): void {
  if (isStandalone()) {
    el.installKicker.textContent = 'Установлено'
    el.installTitle.textContent = 'Приложение уже на экране «Домой»'
    el.installLead.textContent =
      '«Звук из видео» открывается как отдельное приложение и после первой загрузки работает без интернета.'
    el.installSteps.hidden = true
    el.installNote.textContent =
      'Видео обрабатывается локально и никуда не загружается. Готовые файлы сохраняйте в приложение «Файлы».'
  } else {
    el.installKicker.textContent = 'Установка'
    el.installTitle.textContent = 'Добавьте на экран «Домой»'
    el.installLead.textContent =
      'После установки приложение открывается на весь экран и работает без интернета.'
    el.installSteps.hidden = false
    el.installNote.textContent = isIOS
      ? 'На iPhone установка доступна только из Safari. Открывать приложение нужно по HTTPS-адресу.'
      : 'На iPhone установка доступна только из Safari. На компьютере приложение уже работает в браузере, а готовые файлы скачиваются напрямую.'
  }
  openModal(el.installSheet, el.installCloseBtn)
}

/* ──────────────────────────────────────────────────────────────
   PWA
   ────────────────────────────────────────────────────────────── */

function setupPwa(): void {
  if (!('serviceWorker' in navigator)) return
  let updateSW: ReturnType<typeof registerSW> | undefined
  updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      showToast('Доступна новая версия приложения.', {
        actionLabel: 'Обновить',
        duration: 20000,
        onAction: () => {
          void updateSW?.(true)
        },
      })
    },
    onOfflineReady() {
      if (!el.toast.classList.contains('is-visible')) {
        showToast('Готово к работе офлайн — интернет больше не нужен.')
      }
    },
    onRegisterError(error) {
      console.warn('Не удалось зарегистрировать service worker:', error)
    },
  })
}

function checkInterruptedConversion(): void {
  try {
    const raw = localStorage.getItem(INFLIGHT_KEY)
    if (!raw) return
    localStorage.removeItem(INFLIGHT_KEY)
    const parsed = JSON.parse(raw) as { at?: number }
    if (typeof parsed.at === 'number' && Date.now() - parsed.at < 24 * 60 * 60 * 1000) {
      el.crashNotice.hidden = false
    }
  } catch {
    try {
      localStorage.removeItem(INFLIGHT_KEY)
    } catch {
      /* noop */
    }
  }
}

/* ──────────────────────────────────────────────────────────────
   События
   ────────────────────────────────────────────────────────────── */

function bindEvents(): void {
  // Выбор файла
  el.fileInput.addEventListener('change', () => {
    const file = el.fileInput.files?.[0]
    el.fileInput.value = ''
    if (file) void handleFile(file)
  })

  el.replaceBtn.addEventListener('click', () => el.fileInput.click())
  el.editBackBtn.addEventListener('click', resetToPick)

  for (const eventName of ['dragenter', 'dragover'] as const) {
    el.dropzone.addEventListener(eventName, (event) => {
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      el.dropzone.classList.add('is-dragover')
    })
  }
  for (const eventName of ['dragleave', 'dragend'] as const) {
    el.dropzone.addEventListener(eventName, () => el.dropzone.classList.remove('is-dragover'))
  }
  el.dropzone.addEventListener('drop', (event) => {
    event.preventDefault()
    el.dropzone.classList.remove('is-dragover')
    const file = event.dataTransfer?.files?.[0]
    if (file) void handleFile(file)
  })
  window.addEventListener('dragover', (event) => event.preventDefault())
  window.addEventListener('drop', (event) => event.preventDefault())

  el.crashNoticeClose.addEventListener('click', () => {
    el.crashNotice.hidden = true
  })

  // Формат
  el.formatMp3.addEventListener('click', () => selectFormat('mp3'))
  el.formatM4a.addEventListener('click', () => selectFormat('m4a'))
  for (const button of [el.formatMp3, el.formatM4a]) {
    button.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      const next: AudioFormat = button === el.formatMp3 ? 'm4a' : 'mp3'
      selectFormat(next)
      ;(next === 'mp3' ? el.formatMp3 : el.formatM4a).focus()
    })
  }

  // Битрейт
  el.bitrateSeg.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.seg-btn') : null
    if (!target) return
    selectBitrate(Number(target.dataset.bitrate))
  })
  el.bitrateSeg.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.seg-btn') : null
    if (!target) return
    event.preventDefault()
    const list = BITRATES[settings.format]
    const current = list.indexOf(settings.bitrateByFormat[settings.format])
    const direction = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : -1
    const next = list[(current + direction + list.length) % list.length]
    selectBitrate(next)
    el.bitrateSeg.querySelector<HTMLButtonElement>(`[data-bitrate="${next}"]`)?.focus()
  })

  // Обрезка
  el.trimToggle.addEventListener('change', () => {
    if (!source || !canTrimSource()) {
      settings.trimEnabled = false
      renderEdit()
      updateCta()
      return
    }
    stopPreview(false)
    settings.trimEnabled = el.trimToggle.checked
    settings.start = 0
    settings.end = source.duration
    renderEdit()
    updateCta()
  })

  el.editView.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.step-btn') : null
    if (!target || target.disabled) return
    const bound = target.dataset.bound as 'start' | 'end'
    const delta = Number(target.dataset.delta)
    applyHandleDelta(bound, delta)
  })

  el.startHandle.addEventListener('keydown', (event) => handleHandleKey(event, 'start'))
  el.endHandle.addEventListener('keydown', (event) => handleHandleKey(event, 'end'))

  el.timeline.addEventListener('pointerdown', (event) => {
    if (!source || !canTrimSource() || !settings.trimEnabled || analyzing) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const target = event.target instanceof Element ? event.target : null
    let handle: 'start' | 'end'
    if (target?.closest('#startHandle')) handle = 'start'
    else if (target?.closest('#endHandle')) handle = 'end'
    else handle = nearestHandle(event.clientX)

    event.preventDefault()
    drag = { pointerId: event.pointerId, handle }
    el.timeline.classList.add('is-dragging')
    el.startHandle.classList.toggle('is-active', handle === 'start')
    el.endHandle.classList.toggle('is-active', handle === 'end')
    try {
      el.timeline.setPointerCapture(event.pointerId)
    } catch {
      /* noop */
    }
    updateTrimBoundary(handle, fractionFromClientX(event.clientX))
    ;(handle === 'start' ? el.startHandle : el.endHandle).focus({ preventScroll: true })
  })
  el.timeline.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    updateTrimBoundary(drag.handle, fractionFromClientX(event.clientX))
  })
  const finishDrag = (event: PointerEvent): void => {
    if (!drag || event.pointerId !== drag.pointerId) return
    const pointerId = drag.pointerId
    drag = null
    el.timeline.classList.remove('is-dragging')
    el.startHandle.classList.remove('is-active')
    el.endHandle.classList.remove('is-active')
    try {
      if (el.timeline.hasPointerCapture(pointerId)) el.timeline.releasePointerCapture(pointerId)
    } catch {
      /* noop */
    }
  }
  el.timeline.addEventListener('pointerup', finishDrag)
  el.timeline.addEventListener('pointercancel', finishDrag)
  el.timeline.addEventListener('lostpointercapture', finishDrag)

  // Прослушивание исходника
  el.previewBtn.addEventListener('click', () => {
    void togglePreview()
  })
  el.previewAudio.addEventListener('loadedmetadata', adoptDurationFromPreview)
  el.previewAudio.addEventListener('durationchange', adoptDurationFromPreview)
  el.previewAudio.addEventListener('error', () => {
    if (!source || el.previewAudio.getAttribute('src') !== source.url) return
    previewPlaying = false
    source.previewAvailable = false
    renderEdit()
  })
  el.previewAudio.addEventListener('timeupdate', () => {
    if (!previewPlaying || !source) return
    const segment = currentSegment()
    if (segment.known && el.previewAudio.currentTime >= segment.end - 0.035) {
      el.previewAudio.pause()
      previewPlaying = false
      try {
        el.previewAudio.currentTime = segment.start
      } catch {
        /* noop */
      }
      updatePreviewUi()
      return
    }
    updatePreviewUi()
  })
  el.previewAudio.addEventListener('pause', () => {
    if (!previewPlaying) return
    previewPlaying = false
    updatePreviewUi()
  })
  el.previewAudio.addEventListener('ended', () => {
    previewPlaying = false
    updatePreviewUi()
  })

  // Конвертация
  el.convertBtn.addEventListener('click', () => {
    void startConversion()
  })
  el.cancelBtn.addEventListener('click', cancelConversion)

  // Результат
  el.resultPlayBtn.addEventListener('click', () => {
    void toggleResultPlayback()
  })
  el.resultAudio.addEventListener('loadedmetadata', () => {
    if (!result) return
    const duration = el.resultAudio.duration
    if (Number.isFinite(duration) && duration > 0) {
      result.duration = duration
      updateResultDurationUi(duration)
    }
  })
  el.resultAudio.addEventListener('timeupdate', () => {
    if (!result) return
    const duration = Number.isFinite(el.resultAudio.duration) ? el.resultAudio.duration : result.duration
    if (resultSeeking) {
      el.resultCurrent.textContent = formatClock(el.resultAudio.currentTime || 0)
    } else {
      updateResultSeekUi(el.resultAudio.currentTime || 0, duration, true)
    }
  })
  el.resultAudio.addEventListener('play', () => {
    el.resultPlayBtn.classList.add('is-playing')
    el.resultPlayBtn.setAttribute('aria-label', 'Поставить на паузу')
  })
  el.resultAudio.addEventListener('pause', () => {
    el.resultPlayBtn.classList.remove('is-playing')
    el.resultPlayBtn.setAttribute('aria-label', 'Воспроизвести результат')
  })
  el.resultAudio.addEventListener('ended', () => {
    el.resultPlayBtn.classList.remove('is-playing')
    el.resultPlayBtn.setAttribute('aria-label', 'Воспроизвести результат')
    el.resultSeek.value = '0'
    el.resultSeek.style.setProperty('--val', '0%')
    el.resultCurrent.textContent = '00:00'
  })
  el.resultAudio.addEventListener('error', () => {
    if (!result || !el.resultAudio.hasAttribute('src')) return
    el.resultPlayBtn.classList.remove('is-playing')
    showToast('Не удалось воспроизвести результат, но файл можно сохранить.', { duration: 5000 })
  })

  el.resultSeek.addEventListener('pointerdown', () => {
    resultSeeking = true
  })
  const releaseSeek = (): void => {
    resultSeeking = false
  }
  window.addEventListener('pointerup', releaseSeek)
  window.addEventListener('pointercancel', releaseSeek)
  el.resultSeek.addEventListener('input', () => {
    if (!result) return
    const value = Number(el.resultSeek.value)
    const duration = Number.isFinite(el.resultAudio.duration) && el.resultAudio.duration > 0
      ? el.resultAudio.duration
      : result.duration
    if (Number.isFinite(value)) {
      try {
        el.resultAudio.currentTime = value
      } catch {
        /* noop */
      }
      updateResultSeekUi(value, duration, false)
    }
  })
  el.resultSeek.addEventListener('change', () => {
    resultSeeking = false
  })

  el.saveBtn.addEventListener('click', () => {
    void handleSave()
  })
  el.editAgainBtn.addEventListener('click', () => {
    if (!source) {
      resetToPick()
      return
    }
    stopPreview(false)
    disposeResult()
    renderSource()
    renderEdit()
    showView('edit', { focus: true })
  })
  el.againBtn.addEventListener('click', resetToPick)

  // Установка
  el.installBtn.addEventListener('click', openInstallSheet)
  el.installCloseBtn.addEventListener('click', () => closeModal(el.installSheet))
  el.installCloseIcon.addEventListener('click', () => closeModal(el.installSheet))
  el.installSheet.addEventListener('click', (event) => {
    if (event.target === el.installSheet) closeModal(el.installSheet)
  })

  // Ошибка
  el.errorRetryBtn.addEventListener('click', () => {
    const action = retryAction
    retryAction = null
    closeModal(el.errorModal, false)
    if (action) window.setTimeout(action, 0)
  })
  el.errorEditBtn.addEventListener('click', dismissErrorDialog)
  el.errorCloseIcon.addEventListener('click', dismissErrorDialog)
  el.errorModal.addEventListener('click', (event) => {
    if (event.target === el.errorModal) dismissErrorDialog()
  })

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || modalStack.length === 0) return
    const top = modalStack[modalStack.length - 1]
    if (top === el.installSheet) closeModal(el.installSheet)
    else if (top === el.errorModal) dismissErrorDialog()
  })

  // Если вкладка/приложение уходит в фон во время прослушивания — остановим его.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (previewPlaying) stopPreview(true)
      if (!el.resultAudio.paused) el.resultAudio.pause()
    }
  })
}

function nearestHandle(clientX: number): 'start' | 'end' {
  if (!source) return 'start'
  const rect = el.timeline.getBoundingClientRect()
  const usable = Math.max(1, rect.width - 28)
  const left = rect.left + 14
  const startX = left + usable * clamp(settings.start / source.duration, 0, 1)
  const endX = left + usable * clamp(settings.end / source.duration, 0, 1)
  return Math.abs(clientX - startX) <= Math.abs(clientX - endX) ? 'start' : 'end'
}

function fractionFromClientX(clientX: number): number {
  const rect = el.timeline.getBoundingClientRect()
  const usable = Math.max(1, rect.width - 28)
  return clamp((clientX - rect.left - 14) / usable, 0, 1)
}

function handleHandleKey(event: KeyboardEvent, handle: 'start' | 'end'): void {
  if (!source || !canTrimSource() || !settings.trimEnabled) return
  const step = event.shiftKey ? 1 : 0.1
  let handled = true

  if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
    applyHandleDelta(handle, -step)
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
    applyHandleDelta(handle, step)
  } else if (event.key === 'Home') {
    if (handle === 'start') settings.start = 0
    else settings.end = Math.min(source.duration, settings.start + MIN_TRIM)
    renderEdit()
    updateCta()
  } else if (event.key === 'End') {
    if (handle === 'start') settings.start = Math.max(0, settings.end - MIN_TRIM)
    else settings.end = source.duration
    renderEdit()
    updateCta()
  } else {
    handled = false
  }

  if (handled) event.preventDefault()
}

/* ──────────────────────────────────────────────────────────────
   Старт
   ────────────────────────────────────────────────────────────── */

function init(): void {
  loadPreferences()
  refreshInstallButton()
  checkInterruptedConversion()
  bindEvents()
  renderEdit()
  showView('pick')
  setupPwa()
}

init()
