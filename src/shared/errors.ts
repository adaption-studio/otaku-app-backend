export type ErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "WALLET_NOT_FOUND"
  | "INVALID_NONCE"
  | "INVALID_CODE"
  | "DOMAIN_NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "PAYLOAD_TOO_LARGE"
  | "UPSTREAM_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface AppErrorInit {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly publicMessage: string;
  readonly internalDetail?: string | undefined;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly publicMessage: string;

  constructor(init: AppErrorInit) {
    super(init.internalDetail ?? init.publicMessage);
    this.name = "AppError";
    this.code = init.code;
    this.httpStatus = init.httpStatus;
    this.publicMessage = init.publicMessage;
  }

  static validation(publicMessage: string, internalDetail?: string): AppError {
    return new AppError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      publicMessage,
      internalDetail,
    });
  }

  static unauthorized(publicMessage = "Authentication is required."): AppError {
    return new AppError({
      code: "UNAUTHORIZED",
      httpStatus: 401,
      publicMessage,
    });
  }

  static invalidNonce(publicMessage = "Challenge nonce is invalid or expired."): AppError {
    return new AppError({
      code: "INVALID_NONCE",
      httpStatus: 401,
      publicMessage,
    });
  }

  static forbidden(publicMessage = "You do not have access to this resource."): AppError {
    return new AppError({
      code: "FORBIDDEN",
      httpStatus: 403,
      publicMessage,
    });
  }

  static notFound(publicMessage = "The requested resource was not found."): AppError {
    return new AppError({
      code: "NOT_FOUND",
      httpStatus: 404,
      publicMessage,
    });
  }

  static walletNotFound(): AppError {
    return new AppError({
      code: "WALLET_NOT_FOUND",
      httpStatus: 404,
      publicMessage: "Wallet is not registered yet.",
    });
  }

  static domainNotFound(publicMessage = "Solana domain could not be resolved."): AppError {
    return new AppError({
      code: "DOMAIN_NOT_FOUND",
      httpStatus: 404,
      publicMessage,
    });
  }

  static conflict(publicMessage: string): AppError {
    return new AppError({
      code: "CONFLICT",
      httpStatus: 409,
      publicMessage,
    });
  }

  static payloadTooLarge(publicMessage = "Request payload exceeds the maximum allowed size."): AppError {
    return new AppError({
      code: "PAYLOAD_TOO_LARGE",
      httpStatus: 413,
      publicMessage,
    });
  }

  static rateLimited(publicMessage = "Too many requests. Please slow down."): AppError {
    return new AppError({
      code: "RATE_LIMITED",
      httpStatus: 429,
      publicMessage,
    });
  }

  static upstream(
    publicMessage = "Upstream market provider is temporarily unavailable.",
    internalDetail?: string,
  ): AppError {
    return new AppError({
      code: "UPSTREAM_UNAVAILABLE",
      httpStatus: 502,
      publicMessage,
      internalDetail,
    });
  }

  static internal(internalDetail?: string): AppError {
    return new AppError({
      code: "INTERNAL_ERROR",
      httpStatus: 500,
      publicMessage: "An unexpected server error occurred.",
      internalDetail,
    });
  }
}
