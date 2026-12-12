import express, { type Request, type Response } from "express";
import cookieParser from "cookie-parser";
import { handleLogin, userIdFromRequest } from "./auth/login";
import { handlePasswordReset, handleResetRequest } from "./auth/passwordReset";
import { createNote, listNotes } from "./notes/notesService";
import { searchNotes } from "./notes/search";
import type { Note } from "./storage/db";
import { formatCreatedDate, formatDueDate, isOverdue } from "./utils/dates";

const app = express();
app.use(express.json(), express.urlencoded({ extended: false }), cookieParser());
app.use(express.static("public"));

const toView = (note: Note) => ({
  ...note,
  createdLabel: formatCreatedDate(note.createdAt),
  dueLabel: note.dueDate ? formatDueDate(note.dueDate) : null,
  overdue: note.dueDate ? isOverdue(note.dueDate) : false,
});

function withUser(handler: (userId: string, req: Request, res: Response) => void) {
  return (req: Request, res: Response) => {
    const userId = userIdFromRequest(req);
    if (!userId) return res.status(401).json({ error: "Not signed in" });
    handler(userId, req, res);
  };
}

app.post("/api/login", handleLogin);
app.post("/api/password-reset/request", handleResetRequest);
app.post("/api/password-reset", handlePasswordReset);

app.get("/api/notes", withUser((userId, req, res) => {
  const result = listNotes(userId, Number(req.query.page ?? 1));
  res.json({ ...result, notes: result.notes.map(toView) });
}));

app.post("/api/notes", withUser((userId, req, res) => {
  const { title, body, dueDate } = req.body;
  res.status(201).json(toView(createNote(userId, title ?? "", body ?? "", dueDate || undefined)));
}));

app.get("/api/search", withUser((userId, req, res) => {
  res.json({ notes: searchNotes(userId, req.query.q as string).map(toView) });
}));

app.get("/dashboard", (_req, res) => {
  res.send(`<!doctype html>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Jotter</title>
    <div id="app"></div>
    <script src="/app.js"></script>`);
});

// Page behind the emailed reset link. Tokens are UUIDs, so drop anything else.
app.get("/password-reset", (req, res) => {
  const token = String(req.query.token ?? "").replace(/[^a-f0-9-]/gi, "");
  res.send(`<!doctype html>
    <title>Reset password</title>
    <form method="post" action="/api/password-reset">
      <input type="hidden" name="token" value="${token}">
      <input type="password" name="password" placeholder="New password" minlength="8" required>
      <button>Set new password</button>
    </form>`);
});

app.listen(3000);
