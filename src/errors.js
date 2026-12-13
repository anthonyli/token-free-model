export class GatewayError extends Error {
  constructor(message, { status = 500, code = 'gateway_error', retryable = false, retryAfterMs = 0, cause } = {}) {
    super(message, { cause });
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export function invalid(message) {
  return new GatewayError(message, { status: 400, code: 'invalid_request' });
}

export function errorBody(error) {
  return {
    error: {
      message: error instanceof GatewayError ? error.message : '网关内部错误',
      type: error instanceof GatewayError ? error.code : 'internal_error',
      code: error instanceof GatewayError ? error.code : 'internal_error',
    },
  };
}
