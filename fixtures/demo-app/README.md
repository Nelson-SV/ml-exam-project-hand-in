# Jotter

A small web app for short notes with optional due dates.

## Features
- Sign in with email and password, or reset a forgotten password
- Create notes (short snippets) with an optional due date
- Browse notes page by page, newest first
- Search notes by title or text

## Layout
- `src/server.ts` – HTTP routes
- `src/auth/` – login, sessions, password reset
- `src/notes/` – creating, listing and searching notes
- `src/storage/` – in-memory data store
- `src/utils/` – date formatting
- `public/app.js` – browser code for the dashboard
