import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { JwtPayload } from "jsonwebtoken";
import { env } from "../config/env";
import { UnauthorizedError } from "../utils/errors";

declare global {
  namespace Express {
    interface Request {
      // Decoded JWT claims, set by requireAuth.
      auth?: JwtPayload;
    }
  }
}

// Rejects the request with 401 unless it carries `Authorization: Bearer <token>`
// signed with JWT_SECRET. Expiry (`exp`) and `nbf` are enforced when present.
export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  if (!match) throw new UnauthorizedError("Missing or malformed Authorization header");

  let payload: string | JwtPayload;
  try {
    payload = jwt.verify(match[1], env.jwtSecret, { algorithms: ["HS256"] });
  } catch (err) {
    const message = err instanceof jwt.TokenExpiredError ? "Token expired" : "Invalid token";
    throw new UnauthorizedError(message);
  }

  if (typeof payload === "string") throw new UnauthorizedError("Invalid token");
  req.auth = payload;
  next();
}
