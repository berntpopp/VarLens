import { AppError } from '../../ipc/errors'
import { ErrorCode } from '../../../shared/types/errors'

/**
 * An external service failed: unreachable, too slow, an HTTP error, or an
 * answer that does not have the documented shape. Carries a text for the user,
 * so a failed lookup is never mistaken for one that found nothing.
 */
export class UpstreamError extends AppError {
  constructor(message: string, userMessage: string, options: { cause?: unknown } = {}) {
    super(ErrorCode.UNAVAILABLE_UPSTREAM, message, userMessage)
    this.name = 'UpstreamError'
    this.cause = options.cause
  }

  /** Classify whatever a fetch or body read of `service` threw. */
  static from(service: string, error: unknown): UpstreamError {
    if (error instanceof UpstreamError) return error
    const name = error instanceof Error ? error.name : ''
    const message = error instanceof Error ? error.message : String(error)
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new UpstreamError(message, `${service} did not answer in time. Please try again.`, {
        cause: error
      })
    }
    if (error instanceof SyntaxError) return UpstreamError.invalidResponse(service, message)
    return new UpstreamError(
      message,
      `${service} could not be reached. Check the network connection and try again.`,
      { cause: error }
    )
  }

  static http(service: string, message: string, status: number): UpstreamError {
    return new UpstreamError(
      message,
      `${service} answered with an error (HTTP ${status}). Please try again later.`
    )
  }

  static invalidResponse(service: string, message: string): UpstreamError {
    return new UpstreamError(message, `${service} sent an answer VarLens cannot read.`)
  }
}
