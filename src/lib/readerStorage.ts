/** Client-side read/bookmark helpers (localStorage). */

const READ_KEY = "reader_read_ids";
const STAR_KEY = "reader_star_ids";
export const READER_STORAGE_EVENT = "reader-storage-change";

function loadSet(key: string): Set<number> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as number[];
    return new Set(arr.map(Number).filter((n) => !Number.isNaN(n)));
  } catch {
    return new Set();
  }
}

function saveSet(key: string, set: Set<number>) {
  localStorage.setItem(key, JSON.stringify([...set]));
  try {
    window.dispatchEvent(new CustomEvent(READER_STORAGE_EVENT, { detail: { key } }));
  } catch {
    /* ignore */
  }
}

export function getReadIds(): Set<number> {
  return loadSet(READ_KEY);
}

export function getStarIds(): Set<number> {
  return loadSet(STAR_KEY);
}

export function toggleRead(id: number): boolean {
  const s = loadSet(READ_KEY);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  saveSet(READ_KEY, s);
  return s.has(id);
}

export function toggleStar(id: number): boolean {
  const s = loadSet(STAR_KEY);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  saveSet(STAR_KEY, s);
  return s.has(id);
}
