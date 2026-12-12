export interface User {
  id: string;
  email: string;
  passwordHash: string;
}

export interface Session {
  token: string;
  userId: string;
  expiresAt: number;
}

export interface Note {
  id: string;
  userId: string;
  title: string;
  body: string;
  createdAt: string;
  dueDate?: string;
}

// In-memory store. Everything is cleared when the server restarts.
const users = new Map<string, User>([
  // Demo account; password is "correct-horse-42" (sha256, as in auth/login.ts).
  ["u1", { id: "u1", email: "demo@jotter.test", passwordHash: "04fb8b28a8996c4b3bdf8e1ad753713531f11cd52af8aa45fd1148ec6fb0c000" }],
]);
const sessions = new Map<string, Session>();
const notes: Note[] = [];
const resetTokens = new Map<string, string>(); // reset token -> user id

export const db = {
  findUserByEmail: (email: string) => [...users.values()].find((u) => u.email === email),
  findUserById: (id: string) => users.get(id),
  saveUser: (user: User) => users.set(user.id, user),

  findSession: (token: string) => sessions.get(token),
  saveSession: (session: Session) => sessions.set(session.token, session),
  deleteSessionsForUser: (userId: string) => {
    for (const [token, s] of sessions) if (s.userId === userId) sessions.delete(token);
  },

  saveResetToken: (token: string, userId: string) => resetTokens.set(token, userId),
  takeResetToken: (token: string) => {
    const userId = resetTokens.get(token);
    resetTokens.delete(token);
    return userId;
  },

  addNote: (note: Note) => notes.push(note),
  notesForUser: (userId: string) => notes.filter((n) => n.userId === userId),
};
