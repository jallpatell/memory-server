/** Errors that are safe to show to API callers. Anything else becomes a generic 500. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(400, "invalid_request", message, details);
  }
}
export class UnauthorizedError extends AppError {
  constructor(message = "missing or invalid API key") {
    super(401, "unauthorized", message);
  }
}
export class ForbiddenError extends AppError {
  constructor(message = "this API key lacks the required scope") {
    super(403, "forbidden", message);
  }
}
export class NotFoundError extends AppError {
  constructor(message = "memory not found") {
    super(404, "not_found", message);
  }
}
export class ConflictError extends AppError {
  constructor(message: string, currentRevision: number) {
    super(409, "revision_conflict", message, { currentRevision });
  }
}
export class IdempotencyError extends AppError {
  constructor() {
    super(422, "idempotency_key_reused", "this Idempotency-Key was already used with a different request body");
  }
}
export class BodyTooLargeError extends AppError {
  constructor() {
    super(413, "body_too_large", "request body too large");
  }
}
