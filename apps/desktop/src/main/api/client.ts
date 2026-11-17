import {
  blocksUploadSchema,
  deviceExchangeSchema,
  entryUpsertSchema,
  heartbeatSchema,
  idSchema,
  screenshotRegisterSchema,
  screenshotUploadSchema,
  type BlockUpload,
  type BlocksUploadResponse,
  type DeviceExchangeRequest,
  type DeviceLoginResponse,
  type EntryDto,
  type EntryUpsert,
  type MeResponse,
  type OwnSummary,
  type Platform,
  type RunningEntryResponse,
  type ScreenshotDeleteResponse,
  type ScreenshotDto,
  type ScreenshotRegisterRequest,
  type ScreenshotUploadRequest,
  type ScreenshotUploadResponse,
} from '@quart/shared'
import { QuartApiError, QuartNetworkError, QuartValidationError } from './errors'

export interface QuartClientOptions {
  /** The server address, or a function read on every request (the person may change it while signed out). */
  baseUrl: string | (() => string)
  fetch?: typeof fetch
  getToken: () => string | null
  /** Per-request timeout, default 30 s. */
  timeoutMs?: number
  /** Timeout for signed-URL uploads, default 120 s. */
  uploadTimeoutMs?: number
}

interface Schema<T> {
  safeParse(v: unknown): { success: true; data: T } | { success: false; error: unknown }
}

function check<T>(schema: Schema<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value)
  if (!r.success) throw new QuartValidationError(`Invalid ${what}`, { cause: r.error })
  return r.data
}

export class QuartClient {
  private readonly baseUrl: () => string
  private readonly doFetch: typeof fetch
  private readonly getToken: () => string | null
  private readonly timeoutMs: number
  private readonly uploadTimeoutMs: number

  constructor(opts: QuartClientOptions) {
    const { baseUrl } = opts
    this.baseUrl = typeof baseUrl === 'function' ? baseUrl : () => baseUrl
    this.doFetch = opts.fetch ?? ((...a) => globalThis.fetch(...a))
    this.getToken = opts.getToken
    this.timeoutMs = opts.timeoutMs ?? 30_000
    this.uploadTimeoutMs = opts.uploadTimeoutMs ?? 120_000
  }

  /**
   * The desktop's sign-in (Plan 3C): trades a Clerk session token for a Quart device key and
   * `me`. Sent without the device key; the token is checked here first (1 to 8192 characters)
   * and goes nowhere else. Its refusals are `QuartApiError`s with the codes of
   * `DEVICE_EXCHANGE_ERRORS` (`auth/clerk-sign-in.ts` branches on them).
   */
  async deviceExchange(req: DeviceExchangeRequest): Promise<DeviceLoginResponse> {
    const body = check(deviceExchangeSchema, req, 'device exchange request')
    return this.json('POST', '/api/v1/auth/device-exchange', body, false)
  }
  me(): Promise<MeResponse> {
    return this.json('GET', '/api/v1/me')
  }
  ownSummary(): Promise<OwnSummary> {
    return this.json('GET', '/api/v1/me/summary')
  }
  async upsertEntry(id: string, body: EntryUpsert): Promise<EntryDto> {
    check(idSchema, id, 'entry id')
    const b = check(entryUpsertSchema, body, 'entry')
    return this.json('PUT', `/api/v1/entries/${id}`, b)
  }
  async getEntry(id: string): Promise<EntryDto> {
    check(idSchema, id, 'entry id')
    return this.json('GET', `/api/v1/entries/${id}`)
  }
  running(): Promise<RunningEntryResponse> {
    return this.json('GET', '/api/v1/entries/running')
  }
  async uploadBlocks(blocks: BlockUpload[]): Promise<BlocksUploadResponse> {
    const b = check(blocksUploadSchema, { blocks }, 'blocks')
    return this.json('POST', '/api/v1/blocks', b)
  }
  async heartbeat(platform: Platform): Promise<void> {
    const b = check(heartbeatSchema, { platform }, 'heartbeat')
    await this.json('POST', '/api/v1/heartbeat', b)
  }
  async requestScreenshotUpload(req: ScreenshotUploadRequest): Promise<ScreenshotUploadResponse> {
    const b = check(screenshotUploadSchema, req, 'screenshot upload request')
    return this.json('POST', '/api/v1/screenshots/upload-url', b)
  }
  async putObject(url: string, headers: Record<string, string>, body: Uint8Array): Promise<void> {
    const res = await this.send(url, { method: 'PUT', headers, body: body as BodyInit }, this.uploadTimeoutMs)
    if (res.status < 200 || res.status > 299) throw new QuartApiError(res.status, 'upload_failed')
  }
  async registerScreenshot(req: ScreenshotRegisterRequest): Promise<ScreenshotDto> {
    const b = check(screenshotRegisterSchema, req, 'screenshot registration')
    return this.json('POST', '/api/v1/screenshots', b)
  }
  listScreenshots(day: string): Promise<ScreenshotDto[]> {
    return this.json('GET', `/api/v1/screenshots?day=${encodeURIComponent(day)}`)
  }
  async deleteScreenshot(id: string): Promise<ScreenshotDeleteResponse> {
    check(idSchema, id, 'screenshot id')
    return this.json('DELETE', `/api/v1/screenshots/${id}`)
  }

  private async json<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (auth) {
      const token = this.getToken()
      if (token) headers.authorization = `Bearer ${token}`
    }
    const res = await this.send(
      this.baseUrl().replace(/\/+$/, '') + path,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
      this.timeoutMs,
    )
    const text = await res.text().catch(() => '')
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    if (!res.ok) {
      const code =
        parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : 'unknown'
      throw new QuartApiError(res.status, code)
    }
    return parsed as T
  }

  private async send(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      return await this.doFetch(url, { ...init, signal: ctrl.signal })
    } catch (e) {
      const timedOut = ctrl.signal.aborted
      throw new QuartNetworkError(timedOut ? `Request timed out after ${timeoutMs} ms` : 'Network request failed', {
        cause: e,
      })
    } finally {
      clearTimeout(timer)
    }
  }
}
