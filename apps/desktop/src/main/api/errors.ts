/** The server answered with an error status; `code` is the `{ error }` code. */
export class QuartApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Quart API error ${status}: ${code}`)
    this.name = 'QuartApiError'
  }
}

/** The request never got an answer (offline, DNS, reset, timeout). */
export class QuartNetworkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'QuartNetworkError'
  }
}

/** The request body failed local validation; nothing was sent. */
export class QuartValidationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'QuartValidationError'
  }
}
