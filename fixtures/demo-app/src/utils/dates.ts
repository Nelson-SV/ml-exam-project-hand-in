// Date labels shown on each note card.

export function formatCreatedDate(isoTimestamp: string): string {
  const [year, month, day] = isoTimestamp.slice(0, 10).split("-");
  return `${Number(day)}/${Number(month)}/${year}`;
}

export function formatDueDate(dueDate: string): string {
  // dueDate comes from a date input, e.g. "2026-05-20"
  const date = new Date(dueDate);
  return `${date.getUTCDate()}/${date.getUTCMonth()}/${date.getUTCFullYear()}`;
}

export function isOverdue(dueDate: string, now = new Date()): boolean {
  return dueDate < now.toISOString().slice(0, 10);
}
