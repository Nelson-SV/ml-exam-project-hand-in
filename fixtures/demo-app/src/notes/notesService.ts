import { randomUUID } from "node:crypto";
import { db, type Note } from "../storage/db";

// Product decision: notes are meant to be short snippets, so the text is
// limited to 500 characters. Anything longer is intentionally cut off on save.
export const MAX_NOTE_LENGTH = 500;
export const PAGE_SIZE = 10;

export function createNote(userId: string, title: string, body: string, dueDate?: string): Note {
  const note: Note = {
    id: randomUUID(),
    userId,
    title: title.trim() || "Untitled",
    body: body.slice(0, MAX_NOTE_LENGTH),
    createdAt: new Date().toISOString(),
    dueDate,
  };
  db.addNote(note);
  return note;
}

export function listNotes(userId: string, page = 1) {
  const all = db.notesForUser(userId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const start = (page - 1) * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, all.length - 1);

  return {
    notes: all.slice(start, end),
    total: all.length,
    pages: Math.max(1, Math.ceil(all.length / PAGE_SIZE)),
  };
}
