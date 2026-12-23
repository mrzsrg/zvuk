export type AudioFormat = 'mp3' | 'm4a'

export const BITRATES: Record<AudioFormat, readonly number[]> = {
  mp3: [128, 192, 320],
  m4a: [128, 192, 256],
}

const VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', '3gp', '3g2', 'mpg', 'mpeg', 'mts', 'm2ts', 'ts', 'flv', 'wmv', 'ogv',
])

const AUDIO_EXTENSIONS = new Set([
  'mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus', 'aiff', 'aif', 'caf', 'm4b', 'm4r', 'wma', 'amr', 'mp2',
])

const MIME_BY_FORMAT: Record<AudioFormat, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function parseExtension(fileName: string): string {
  const clean = fileName.split(/[?#]/)[0]
  const dot = clean.lastIndexOf('.')
  if (dot <= 0 || dot === clean.length - 1) return ''
  return clean.slice(dot + 1).toLowerCase()
}

export function stripExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot > 0 ? fileName.slice(0, dot) : fileName
}

export function sanitizeBaseName(fileName: string): string {
  const base = stripExtension(fileName)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  const trimmed = Array.from(base).slice(0, 64).join('').trim()
  return trimmed || 'audio'
}

export function isAudioOnlyFile(file: File): boolean {
  const type = file.type.toLowerCase()
  if (type.startsWith('audio/')) return true
  if (type.startsWith('video/')) return false
  return AUDIO_EXTENSIONS.has(parseExtension(file.name))
}

export function isSupportedMediaFile(file: File): boolean {
  const type = file.type.toLowerCase()
  if (type.startsWith('video/') || type.startsWith('audio/')) return true
  const ext = parseExtension(file.name)
  return VIDEO_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext)
}

export function extensionForFormat(format: AudioFormat): string {
  return format === 'mp3' ? 'mp3' : 'm4a'
}

export function mimeForFormat(format: AudioFormat): string {
  return MIME_BY_FORMAT[format]
}

export function sanitizeVirtualExtension(fileName: string): string {
  const ext = parseExtension(fileName).replace(/[^a-z0-9]/g, '')
  return ext && ext.length <= 5 ? ext : 'bin'
}

/** mm:ss[.t] or h:mm:ss[.t]; used for positions and playback clocks. */
export function formatClock(seconds: number, tenths = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) return tenths ? '--:--.-' : '--:--'
  if (tenths) {
    const totalTenths = Math.round(seconds * 10)
    const whole = Math.floor(totalTenths / 10)
    const frac = totalTenths % 10
    const h = Math.floor(whole / 3600)
    const m = Math.floor((whole % 3600) / 60)
    const s = whole % 60
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${frac}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${frac}`
  }
  const whole = Math.floor(seconds + 1e-6)
  const h = Math.floor(whole / 3600)
  const m = Math.floor((whole % 3600) / 60)
  const s = whole % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** Rounds to the nearest second — for totals and media durations. */
export function formatTotal(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--'
  return formatClock(Math.round(seconds), false)
}

export function formatTenths(seconds: number): string {
  return formatClock(Math.max(0, seconds), true)
}

function fileStamp(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds))
  const h = Math.floor(whole / 3600)
  const m = Math.floor((whole % 3600) / 60)
  const s = whole % 60
  const parts = [m, s].map((n) => String(n).padStart(2, '0'))
  if (h > 0) parts.unshift(String(h).padStart(2, '0'))
  return parts.join('-')
}

export function buildOutputName(baseName: string, format: AudioFormat, trim: { start: number; end: number } | null): string {
  const base = sanitizeBaseName(baseName)
  const suffix = trim ? `_${fileStamp(trim.start)}-${fileStamp(trim.end)}` : ''
  return `${base}${suffix}.${extensionForFormat(format)}`
}

function ruNumber(value: number, maximumFractionDigits: number): string {
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits }).format(value)
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 КБ'
  if (bytes < 1024) return `${Math.round(bytes)} Б`
  const kb = bytes / 1024
  if (kb < 1024) return `${ruNumber(Math.round(kb), 0)} КБ`
  const mb = kb / 1024
  if (mb < 1024) {
    const digits = mb < 100 ? 1 : 0
    return `${ruNumber(mb, digits)} МБ`
  }
  return `${ruNumber(mb / 1024, 2)} ГБ`
}

export function estimateOutputBytes(bitrateKbps: number, seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0
  return (seconds * bitrateKbps * 1000) / 8 + 4096
}

export function formatProcessingTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 с'
  const seconds = ms / 1000
  if (seconds < 10) return `${ruNumber(Math.round(seconds * 10) / 10, 1)} с`
  if (seconds < 60) return `${Math.round(seconds)} с`
  const whole = Math.round(seconds)
  const minutes = Math.floor(whole / 60)
  const secs = whole % 60
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60)
    return `${hours} ч ${minutes % 60} мин`
  }
  return secs > 0 ? `${minutes} мин ${secs} с` : `${minutes} мин`
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'меньше секунды'
  if (seconds < 1) return 'меньше секунды'
  if (seconds < 60) return `~${Math.max(1, Math.ceil(seconds))} с`
  return `~${formatTotal(seconds)}`
}

export function formatSpeed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—'
  if (seconds < 10) return `${ruNumber(seconds, 1)}×`
  return `${Math.round(seconds)}×`
}
