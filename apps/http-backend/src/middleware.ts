import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { JWT_SECRET } from "@repo/backend-common/config";

export interface AuthRequest extends Request {
  userId?: string;
}

export function createAuthMiddleware(jwtSecret: string = JWT_SECRET) {
  return function authMiddleware(
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ) {
    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : authHeader;

    if (!token) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }

    try {
      const decoded = jwt.verify(token, jwtSecret);
      if (decoded && typeof decoded !== "string" && "userId" in decoded) {
        req.userId = String(decoded.userId);
        next();
        return;
      }
    } catch {
      // Invalid or expired JWT falls through to 401
    }

    res.status(401).json({ message: "Unauthorized" });
  };
}

export const middleware = createAuthMiddleware();
