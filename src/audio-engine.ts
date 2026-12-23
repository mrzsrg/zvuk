import { FFmpeg } from '@ffmpeg/ffmpeg'
import ffmpegWorkerUrl from '@ffmpeg/ffmpeg/worker?worker&url'
import {
  clamp,
  extensionForFormat,
  mimeForFormat,
  sanitizeVirtualExtension,
  type AudioFormat,
} from './format'

export type ConversionStage = 'loading' | 'reading' | 'converting' | 'finishing'

export type ConversionErrorCode =
  | 'no-audio'
  | 'unsupported'
  | 'memory'
  | 'empty-output'
  | 'load-failed'
  | 'unknown'

export interface ConversionRequest {
  file: File
  format: AudioFormat
  bitrate: number
  /** Начало фрагмента в секундах (используется только при trimEnabled). */
  start: number
  /** Длительность итогового фрагмента в секундах или null, если она неизвестна. */
  expectedDuration: number | null
  trimEnabled: boolean
  title: string
  onStage?: (stage: ConversionStage) => void
  /** ratio — от 0 до 0.99, processedSeconds — позиция в итоговом аудио. */
  onProgress?: (ratio: number, processedSeconds: number) => void
}

export interface ConversionResponse {
  data: Uint8Array
  extension: string
  mime: string
}

export class ConversionCancelledError extends Error {
  constructor() {
    super('Прервано пользователем')
    this.name = 'ConversionCancelledError'
  }
}

export class ConversionError extends Error {
  code: ConversionErrorCode
  logs: string[]

  constructor(code: ConversionErrorCode, message: string, logs: string[] = []) {
    super(message)
    this.name = 'ConversionError'
    this.code = code
    this.logs = logs
  }
}

const PROGRESS_NOISE =
  /^(out_time|out_time_us|out_time_ms|frame=|fps=|stream_\d+|bitrate=|total_size=|dup_frames=|drop_frames=|speed=|progress=)/

function cleanLogs(logs: string[]): string[] {
  const cleaned: string[] = []
  for (const raw of logs) {
    const line = raw.trim()
    if (!line || PROGRESS_NOISE.test(line)) continue
    if (cleaned[cleaned.length - 1] !== line) cleaned.push(line)
  }
  return cleaned.slice(-40)
}

function classifyFailure(raw: string, logs: string[], stage: ConversionStage): ConversionError {
  const rawText = raw.toLowerCase()
  const logText = logs.join('\n').toLowerCase()
  const text = `${rawText}\n${logText}`

  if (/matches no streams|does not contain any stream|stream map .*matches no streams/.test(text)) {
    return new ConversionError(
      'no-audio',
      'В этом файле нет звуковой дорожки. Выберите видео со звуком или аудиофайл.',
      cleanLogs(logs),
    )
  }

  // Ошибки входного файла проверяем раньше памяти: FFmpeg завершает почти любой
  // сбой разбора строкой «Aborted()», и её нельзя принимать за нехватку памяти.
  if (
    /invalid data found|could not find codec parameters|moov atom not found|unknown decoder|decoder .* not found|unsupported codec|no such file|end of file|invalid argument/.test(
      text,
    )
  ) {
    return new ConversionError(
      'unsupported',
      'Не удалось прочитать этот файл. Возможно, формат или кодек не поддерживается. Попробуйте MP4 (H.264) или MOV.',
      cleanLogs(logs),
    )
  }

  const memoryInLogs =
    /cannot allocate memory|out of memory|memory access out of bounds|allocation failed|bad_alloc|enomem|not enough memory|\boom\b/.test(
      text,
    )
  const memoryInRaw = /rangeerror|runtimeerror|aborted\(|unreachable|cannot allocate|memory access/.test(rawText)
  if (memoryInLogs || memoryInRaw) {
    return new ConversionError(
      'memory',
      'iPhone не хватило памяти для этого файла. Попробуйте видео покороче или меньшего размера, закройте лишние вкладки и повторите.',
      cleanLogs(logs),
    )
  }

  if (stage === 'loading') {
    return new ConversionError(
      'load-failed',
      'Не удалось запустить аудиодвижок. Проверьте подключение к интернету и попробуйте ещё раз.',
      cleanLogs(logs),
    )
  }

  return new ConversionError(
    'unknown',
    'Что-то пошло не так во время обработки. Попробуйте ещё раз или выберите другой файл.',
    cleanLogs(logs),
  )
}

function buildArgs(req: ConversionRequest, inputName: string, outputName: string): string[] {
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1']

  if (req.trimEnabled) args.push('-ss', Math.max(0, req.start).toFixed(3))
  args.push('-i', inputName)
  if (req.trimEnabled && req.expectedDuration !== null) {
    args.push('-t', Math.max(0.05, req.expectedDuration).toFixed(3))
  }

  args.push('-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1', '-metadata', `title=${req.title}`)

  if (req.format === 'mp3') {
    args.push('-c:a', 'libmp3lame', '-b:a', `${req.bitrate}k`, '-ar', '44100', '-id3v2_version', '3')
  } else {
    args.push('-c:a', 'aac', '-b:a', `${req.bitrate}k`, '-ar', '44100', '-movflags', '+faststart', '-f', 'ipod')
  }

  args.push(outputName)
  return args
}

/**
 * Обёртка над ffmpeg.wasm (single-thread).
 * Воркер живёт только во время одной конвертации и затем завершается,
 * чтобы сразу вернуть память системе — это важно на iPhone.
 */
export class AudioEngine {
  private ffmpeg: FFmpeg | null = null
  private cancelled = false
  private running = false

  get busy(): boolean {
    return this.running
  }

  cancel(): void {
    if (!this.running) return
    this.cancelled = true
    this.release(this.ffmpeg)
  }

  private release(instance: FFmpeg | null): void {
    if (this.ffmpeg === instance) this.ffmpeg = null
    if (!instance) return
    try {
      instance.terminate()
    } catch {
      /* воркер уже завершён */
    }
  }

  async convert(req: ConversionRequest): Promise<ConversionResponse> {
    if (this.running) throw new ConversionError('unknown', 'Дождитесь окончания текущей конвертации.')
    this.running = true
    this.cancelled = false

    const ffmpeg = new FFmpeg()
    this.ffmpeg = ffmpeg

    const logs: string[] = []
    let stage: ConversionStage = 'loading'
    let lastRatio = -1
    let inputName = ''
    let outputName = ''

    const extension = extensionForFormat(req.format)
    const mime = mimeForFormat(req.format)
    const expected = req.expectedDuration
    const inputExt = sanitizeVirtualExtension(req.file.name)
    inputName = `input.${inputExt}`
    outputName = `output.${extension}`

    const emitStage = (next: ConversionStage): void => {
      stage = next
      req.onStage?.(next)
    }

    const emitProgress = (processedSeconds: number, fallbackRatio: number): void => {
      if (stage !== 'converting') return
      let ratio: number
      if (expected !== null && expected > 0) {
        ratio = processedSeconds / expected
      } else {
        ratio = fallbackRatio
      }
      if (!Number.isFinite(ratio)) return
      ratio = clamp(ratio, 0, 0.985)
      if (ratio <= lastRatio) return
      lastRatio = ratio
      req.onProgress?.(ratio, processedSeconds)
    }

    ffmpeg.on('log', ({ message }) => {
      logs.push(message)
      if (logs.length > 400) logs.shift()
      const match = /^out_time_us=(\d+)/.exec(message.trim())
      if (match) emitProgress(Number(match[1]) / 1_000_000, Number.NaN)
    })

    ffmpeg.on('progress', ({ progress, time }) => {
      emitProgress(time / 1_000_000, progress)
    })

    try {
      emitStage('loading')
      const base = import.meta.env.BASE_URL || '/'
      const coreURL = new URL(`${base}ffmpeg/ffmpeg-core.js`, window.location.href).href
      const wasmURL = new URL(`${base}ffmpeg/ffmpeg-core.wasm`, window.location.href).href

      await ffmpeg.load({ coreURL, wasmURL, classWorkerURL: ffmpegWorkerUrl })
      if (this.cancelled) throw new ConversionCancelledError()

      emitStage('reading')
      const inputBytes = new Uint8Array(await req.file.arrayBuffer())
      if (this.cancelled) throw new ConversionCancelledError()
      await ffmpeg.writeFile(inputName, inputBytes)
      if (this.cancelled) throw new ConversionCancelledError()

      emitStage('converting')
      const args = buildArgs(req, inputName, outputName)
      const exitCode = (await ffmpeg.exec(args)) as number
      if (this.cancelled) throw new ConversionCancelledError()

      if (exitCode !== 0) {
        throw classifyFailure('', logs, stage)
      }

      emitStage('finishing')
      const output = await ffmpeg.readFile(outputName)
      if (!(output instanceof Uint8Array) || output.byteLength === 0) {
        throw new ConversionError('empty-output', 'На выходе получился пустой файл. Попробуйте другие настройки.', cleanLogs(logs))
      }
      if (this.cancelled) throw new ConversionCancelledError()

      req.onProgress?.(1, expected ?? 0)
      return { data: output, extension, mime }
    } catch (error) {
      if (this.cancelled || error instanceof ConversionCancelledError) {
        throw new ConversionCancelledError()
      }
      if (error instanceof ConversionError) {
        if (error.logs.length === 0) error.logs = cleanLogs(logs)
        throw error
      }
      const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      throw classifyFailure(raw, logs, stage)
    } finally {
      this.release(ffmpeg)
      this.running = false
    }
  }
}
