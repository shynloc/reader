import type {OutlineEntry} from './creation-outline';

type OutlineWorker = Pick<Worker, 'postMessage' | 'terminate' | 'onmessage' | 'onerror' | 'onmessageerror'>;
type WorkerFactory = () => OutlineWorker;
type Pending = {id: number; length: number; resolve: (entries: OutlineEntry[]) => void; reject: (error: Error) => void};

const unavailable = () => new Error('文章大纲暂时不可用，请关闭后重试。');
const cancelled = () => {const error = new Error('大纲解析已取消。'); error.name = 'AbortError'; return error;};

function validHeadings(value: unknown, length: number): value is OutlineEntry[] {
  return Array.isArray(value) && value.every(entry => entry && typeof entry === 'object' &&
    Number.isInteger(entry.level) && entry.level >= 1 && entry.level <= 6 &&
    typeof entry.label === 'string' && Number.isInteger(entry.from) && Number.isInteger(entry.to) &&
    entry.from >= 0 && entry.to >= entry.from && entry.to <= length &&
    Number.isInteger(entry.line) && entry.line >= 1);
}

/** Each client owns one worker. An AbortError indicates cancellation, not failure. */
export function createOutlineClient(factory?: WorkerFactory) {
  let worker: OutlineWorker;
  try {
    if (factory) worker = factory();
    else {
      if (typeof Worker === 'undefined') throw unavailable();
      worker = new Worker(new URL('./creation-outline-worker.ts', import.meta.url), {type: 'module'});
    }
  } catch { throw unavailable(); }

  let pending: Pending | null = null;
  let sequence = 0;
  let closed = false;
  let failed = false;
  const fail = () => {
    if (closed || failed) return;
    failed = true;
    worker.terminate();
    const current = pending;
    pending = null;
    current?.reject(unavailable());
  };
  worker.onmessage = event => {
    if (closed || failed) return;
    const value = event.data;
    if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.id)) {fail(); return;}
    if (!pending || value.id !== pending.id) return;
    if (value.ok !== true || !validHeadings(value.headings, pending.length)) {fail(); return;}
    const current = pending;
    pending = null;
    current.resolve(value.headings);
  };
  worker.onerror = event => {event.preventDefault(); fail();};
  worker.onmessageerror = () => fail();

  return {
    request(source: string): Promise<OutlineEntry[]> {
      if (closed) return Promise.reject(cancelled());
      if (failed) return Promise.reject(unavailable());
      pending?.reject(cancelled());
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        pending = {id, length: source.replace(/\r\n?/g, '\n').length, resolve, reject};
        try {worker.postMessage({id, source});} catch {fail();}
      });
    },
    dispose() {
      if (closed) return;
      closed = true;
      if (!failed) worker.terminate();
      const current = pending;
      pending = null;
      current?.reject(cancelled());
    },
  };
}
