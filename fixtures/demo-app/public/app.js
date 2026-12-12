const root = document.getElementById("app");
let page = 1;

function el(tag, text, props = {}) {
  return Object.assign(document.createElement(tag), { textContent: text ?? "", ...props });
}

function noteCard(note) {
  const card = el("article");
  card.append(el("h3", note.title), el("p", note.body), el("small", `Created ${note.createdLabel}`));
  if (note.dueLabel) card.append(el("small", ` · Due ${note.dueLabel}`));
  return card;
}

async function showNotes() {
  const res = await fetch(`/api/notes?page=${page}`);
  if (!res.ok) return;
  const { notes, total, pages } = await res.json();

  const search = el("input", "", { placeholder: "Search notes" });
  const title = el("input", "", { placeholder: "Title" });
  const body = el("textarea", "", { placeholder: "Write a note" });
  const due = el("input", "", { type: "date" });
  const save = el("button", "Save", { onclick: () => saveNote(title.value, body.value, due.value) });

  root.replaceChildren(
    el("h1", `Your notes (${total})`),
    search,
    el("button", "Search", { onclick: () => runSearch(search.value) }),
    title, body, due, save,
    ...notes.map(noteCard),
    el("button", "Previous", { disabled: page <= 1, onclick: () => { page--; showNotes(); } }),
    el("button", "Next", { disabled: page >= pages, onclick: () => { page++; showNotes(); } }),
  );
}

async function saveNote(title, body, dueDate) {
  await fetch("/api/notes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, body, dueDate }),
  });
  showNotes();
}

async function runSearch(text) {
  const url = text ? `/api/search?q=${encodeURIComponent(text)}` : "/api/search";
  const res = await fetch(url);
  if (!res.ok) return alert("Search failed");
  const { notes } = await res.json();
  root.replaceChildren(el("button", "Back", { onclick: showNotes }), ...notes.map(noteCard));
}

showNotes();
