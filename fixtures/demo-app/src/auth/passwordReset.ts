import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { db } from "../storage/db";
import { createSession, hashPassword } from "./login";

const MIN_PASSWORD_LENGTH = 8;

export function handleResetRequest(req: Request, res: Response) {
  const email = String(req.body.email ?? "").trim().toLowerCase();
  const user = db.findUserByEmail(email);
  if (user) {
    const token = randomUUID();
    db.saveResetToken(token, user.id);
    sendResetEmail(user.email, `/password-reset?token=${token}`);
  }
  // Same answer either way, so nobody can probe which emails exist.
  res.json({ message: "If that account exists, we sent a reset link." });
}

export function handlePasswordReset(req: Request, res: Response) {
  const { token, password } = req.body;
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: "Password is too short" });
  }

  const userId = db.takeResetToken(token);
  const user = userId ? db.findUserById(userId) : undefined;
  if (!user) {
    return res.status(400).json({ error: "Reset link is invalid or already used" });
  }

  db.saveUser({ ...user, passwordHash: hashPassword(password) });

  // Sign out every old session and sign the user in again.
  db.deleteSessionsForUser(user.id);
  const session = createSession(user.id);

  console.log(`Password reset completed for user ${session.userId}`);
  res.redirect("/dashboard");
}

function sendResetEmail(to: string, link: string) {
  console.log(`[mail] to=${to} link=${link}`);
}
