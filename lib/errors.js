// Unified application errors, retryability checks, secret redaction, and error normalization.

export class AppError extends Error {
  constructor(options = {}) {
    const normalized = typeof options === 'string' ? { message: options } : options;
    const { code, message, retryable = false, status, cause } = normalized || {};
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.cause = cause;
  }
}

export const ERROR_CODES = Object.freeze({
  NETWORK: 'NETWORK',
  TIMEOUT: 'TIMEOUT',
  ABORTED: 'ABORTED',
  BUDGET: 'BUDGET',
  NO_AGENT_RUNNER: 'NO_AGENT_RUNNER',
  HTTP_4XX: 'HTTP_4XX',
  HTTP_5XX: 'HTTP_5XX',
  RATE_LIMIT: 'RATE_LIMIT',
  PARSE: 'PARSE',
  VALIDATION: 'VALIDATION',
  IO: 'IO',
  UNKNOWN: 'UNKNOWN'
});

export function isRetryable(err) {
  if (!err) return false;
  if (err.code === 'TIMEOUT' || err.code === 'ABORTED') return false;
  if (err.retryable === true) return true;
  if (err.status === 429) return true;
  if (err.status >= 500 && err.status <= 599) return true;
  return ['NETWORK', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED']
    .includes(err.code);
}

export function redactSecret(text) {
  if (text === null || text === undefined) return '';
  let result = String(text);

  result = result.replace(
    /(\bBearer\s+)[A-Za-z0-9._\-+/=\]]{6,}/gi,
    '$1***'
  );
  result = result.replace(
    /(\b(?:apiKey|api_key|apikey)\s*=\s*)[^\s&]+/gi,
    '$1***'
  );
  result = result.replace(
    /(\b(?:api_key|apiKey)\s*:\s*)[^\s,\r\n]+/gi,
    '$1***'
  );
  result = result.replace(
    /(\bauthorization\s*:\s*)[^\r\n]*/gi,
    '$1***'
  );

  return result;
}

export function toAppError(err, fallbackCode) {
  if (!err) {
    return new AppError({
      code: fallbackCode || 'UNKNOWN',
      message: 'unknown error'
    });
  }

  if (err instanceof AppError) return err;

  if (err instanceof Error) {
    const appError = new AppError({
      code: err.code || fallbackCode || 'UNKNOWN',
      message: err.message || String(err),
      retryable: err.retryable === true,
      status: err.status,
      cause: err
    });
    if (err.stack) appError.stack = err.stack;
    return appError;
  }

  return new AppError({
    code: (typeof err === 'object' && err.code) || fallbackCode || 'UNKNOWN',
    message: typeof err === 'object' && err.message ? String(err.message) : String(err),
    retryable: typeof err === 'object' && err.retryable === true,
    status: typeof err === 'object' ? err.status : undefined,
    cause: err
  });
}