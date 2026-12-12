import { randomUUID, createHash } from "node:crypto";
import type { Request, Response } from "express";
import { db, type Session } from "../storage/db";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashPassword(password: string): string {
  return createHash("sha256").update(password).digest("hex");
}

export function createSession(userId: string): Session {
  return { token: randomUUID(), userId, expiresAt: Date.now() + SESSION_TTL_MS };
}

export function handleLogin(req: Request, res: Response) {
  const email = String(req.body.email ?? "").trim().toLowerCase();
  const user = db.findUserByEmail(email);

  if (!user || user.passwordHash !== hashPassword(req.body.password)) {
    return res.status(401).json({ error: "Wrong email or password" });
  }

  const session = createSession(user.id);
  db.saveSession(session);
  res.cookie("session", session.token, { httpOnly: true, maxAge: SESSION_TTL_MS });
  res.redirect("/dashboard");
}

export function userIdFromRequest(req: Request): string | null {
  const session = db.findSession(req.cookies.session);
  if (!session || session.expiresAt < Date.now()) return null;
  return session.userId;
}
