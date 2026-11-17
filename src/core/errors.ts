/**
 * Why a shape request could not be served.
 *
 * - `NOT_FOUND`: the model does not exist.
 * - `DENIED`: the policies grant this user no rows at all.
 * - `UNSUPPORTED`: a policy uses a construct the compiler cannot translate yet.
 *   Access is refused instead of guessed.
 * - `BAD_REQUEST`: `select` or `where` of the request is invalid.
 */
export type AccessErrorCode = 'NOT_FOUND' | 'DENIED' | 'UNSUPPORTED' | 'BAD_REQUEST'

export class AccessError extends Error {
  readonly code: AccessErrorCode

  constructor(code: AccessErrorCode, message: string) {
    super(message)
    this.name = 'AccessError'
    this.code = code
  }
}

/** Thrown while compiling a policy expression the compiler does not understand. */
export class UnsupportedPolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedPolicyError'
  }
}
