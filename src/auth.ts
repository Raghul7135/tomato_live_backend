import type { FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { AppError } from './errors.js';
import type { AuthUser, Role } from './types.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

export function signToken(sub: string, role: Role, expiresIn = '24h'): string {
  return jwt.sign({ sub, role }, config.jwtSecret, { expiresIn } as jwt.SignOptions);
}

export function verifyToken(token: string): AuthUser {
  try {
    const decoded = jwt.verify(token, config.jwtSecret) as { sub?: string; role?: Role };
    if (!decoded.sub || !decoded.role) {
      throw new AppError(401, 'INVALID_TOKEN', 'Token payload missing sub or role');
    }
    return { sub: decoded.sub, role: decoded.role };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
  }
}

export function extractAuthUser(request: FastifyRequest, allowQueryToken = false): AuthUser {
  const authHeader = request.headers.authorization;
  let token = '';

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (allowQueryToken && typeof (request.query as Record<string, unknown>)?.token === 'string') {
    token = (request.query as Record<string, string>).token;
  }

  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer authorization token');
  }

  const user = verifyToken(token);
  request.user = user;
  return user;
}

export function requireRole(
  request: FastifyRequest,
  allowedRoles: Role[],
  allowQueryToken = false
): AuthUser {
  const user = extractAuthUser(request, allowQueryToken);
  if (!allowedRoles.includes(user.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role '${user.role}' is not authorized for this action`
    );
  }
  return user;
}
