import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export function formatErrorResponse(
  code: string,
  message: string,
  details?: unknown,
  requestId?: string
) {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(requestId ? { request_id: requestId } : {}),
    },
  };
}

export function registerErrorHandler(
  error: Error,
  request: FastifyRequest,
  reply: FastifyReply
) {
  if (error instanceof AppError) {
    return reply
      .status(error.statusCode)
      .send(formatErrorResponse(error.code, error.message, error.details, request.id));
  }

  if (error instanceof ZodError) {
    return reply.status(400).send(
      formatErrorResponse(
        'VALIDATION_ERROR',
        'Invalid request payload',
        error.flatten(),
        request.id
      )
    );
  }

  // Fastify validation errors
  const fastifyErr = error as { statusCode?: number; validation?: unknown; code?: string };
  if (fastifyErr.validation) {
    return reply.status(400).send(
      formatErrorResponse(
        'VALIDATION_ERROR',
        error.message,
        fastifyErr.validation,
        request.id
      )
    );
  }

  if (fastifyErr.statusCode && fastifyErr.statusCode < 500) {
    return reply
      .status(fastifyErr.statusCode)
      .send(formatErrorResponse(fastifyErr.code || 'BAD_REQUEST', error.message, undefined, request.id));
  }

  request.log.error(error);
  return reply
    .status(500)
    .send(formatErrorResponse('INTERNAL_ERROR', 'An unexpected error occurred', undefined, request.id));
}
