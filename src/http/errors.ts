/*
 * The errors the API answers with. Clients branch on `code` (stable), never on the message. Anything thrown that is not an
 * AppError is an unexpected error: 500 with a general message, and the details only in the server log.
 */
export const ERROR_CODES = {
  BAD_REQUEST: 'BAD_REQUEST',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  ROUTE_NOT_FOUND: 'ROUTE_NOT_FOUND',
  CONFLICT: 'CONFLICT',
  DUPLICATE: 'DUPLICATE',
  INVALID_STATE: 'INVALID_STATE',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  UPSTREAM_FAILED: 'UPSTREAM_FAILED',
} as const;

/* A field of the request that is wrong: `body.name`, `query.page`. */
export interface FieldError {
  field?: string;
  message: string;
}

export class AppError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string,
    public readonly details?: FieldError[],
  ) {
    super(message);
    this.name = 'AppError';
  }

  static badRequest(message = 'Invalid request', details?: FieldError[]) {
    return new AppError(400, message, ERROR_CODES.BAD_REQUEST, details);
  }
  static unauthorized(message = 'Please log in to continue.') {
    return new AppError(401, message, ERROR_CODES.UNAUTHORIZED);
  }
  static forbidden(message = 'You do not have permission to do this. Ask the Super Admin for access.') {
    return new AppError(403, message, ERROR_CODES.FORBIDDEN);
  }
  static notFound(message = 'Not found') {
    return new AppError(404, message, ERROR_CODES.NOT_FOUND);
  }
  static conflict(message: string, code: string = ERROR_CODES.CONFLICT) {
    return new AppError(409, message, code);
  }
  static duplicate(message: string) {
    return new AppError(409, message, ERROR_CODES.DUPLICATE);
  }
  /* The record is in a state that does not allow this (e.g. editing an active configuration). */
  static state(message: string) {
    return new AppError(409, message, ERROR_CODES.INVALID_STATE);
  }
  static validation(details: FieldError[], message = 'Validation failed') {
    return new AppError(422, message, ERROR_CODES.VALIDATION_ERROR, details);
  }
  static upstream(message: string) {
    return new AppError(502, message, ERROR_CODES.UPSTREAM_FAILED);
  }
}
