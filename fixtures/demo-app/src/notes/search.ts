import { db, type Note } from "../storage/db";

const MAX_RESULTS = 25;

export function searchNotes(userId: string, query: string): Note[] {
  const needle = query.toLowerCase().trim();

  return db
    .notesForUser(userId)
    .filter(
      (note) =>
        note.title.toLowerCase().includes(needle) || note.body.toLowerCase().includes(needle),
    )
    .slice(0, MAX_RESULTS);
}
