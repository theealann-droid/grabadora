// Persistencia en IndexedDB: metadatos de grabaciones + audio en trozos (Float32 por canal).
const DB_NAME = 'grabadora-db';
const DB_VER = 1;
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('recs')) d.createObjectStore('recs', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks', { keyPath: ['recId', 'idx'] });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbPromise;
}

function done(t) {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transacción abortada'));
  });
}

// crypto.randomUUID no existe fuera de contexto seguro (iPad por IP de red): id propio.
export function newId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export async function putRec(meta) {
  const d = await openDb();
  const t = d.transaction('recs', 'readwrite');
  t.objectStore('recs').put(meta);
  await done(t);
}

export async function getRec(id) {
  const d = await openDb();
  const t = d.transaction('recs', 'readonly');
  const r = t.objectStore('recs').get(id);
  await done(t);
  return r.result || null;
}

export async function listRecs() {
  const d = await openDb();
  const t = d.transaction('recs', 'readonly');
  const r = t.objectStore('recs').getAll();
  await done(t);
  return (r.result || []).sort((a, b) => b.created - a.created);
}

export async function putChunk(recId, idx, channels) {
  const d = await openDb();
  const t = d.transaction('chunks', 'readwrite');
  t.objectStore('chunks').put({ recId, idx, data: channels });
  await done(t);
}

function chunkRange(recId) {
  return IDBKeyRange.bound([recId, 0], [recId, Infinity]);
}

export async function getChunks(recId) {
  const d = await openDb();
  const t = d.transaction('chunks', 'readonly');
  const r = t.objectStore('chunks').getAll(chunkRange(recId));
  await done(t);
  return (r.result || []).sort((a, b) => a.idx - b.idx);
}

// Une los trozos en un Float32Array por canal.
export async function loadAudio(recId, channels) {
  const chunks = await getChunks(recId);
  let len = 0;
  for (const c of chunks) len += c.data[0].length;
  const out = [];
  for (let ch = 0; ch < channels; ch++) out.push(new Float32Array(len));
  let pos = 0;
  for (const c of chunks) {
    for (let ch = 0; ch < channels; ch++) out[ch].set(c.data[Math.min(ch, c.data.length - 1)], pos);
    pos += c.data[0].length;
  }
  return { data: out, length: len };
}

export async function deleteRec(recId) {
  const d = await openDb();
  const t = d.transaction(['recs', 'chunks'], 'readwrite');
  t.objectStore('recs').delete(recId);
  t.objectStore('chunks').delete(chunkRange(recId));
  await done(t);
}

export async function duplicateRec(recId, newName) {
  const meta = await getRec(recId);
  if (!meta) throw new Error('No existe la grabación');
  const chunks = await getChunks(recId);
  const id = newId();
  const copy = { ...meta, id, name: newName, created: Date.now(), edl: meta.edl ? meta.edl.map(s => s.slice()) : null };
  const d = await openDb();
  const t = d.transaction(['recs', 'chunks'], 'readwrite');
  t.objectStore('recs').put(copy);
  const cs = t.objectStore('chunks');
  for (const c of chunks) cs.put({ recId: id, idx: c.idx, data: c.data });
  await done(t);
  return copy;
}

export async function requestPersist() {
  try {
    if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist();
  } catch (e) { /* sin soporte */ }
  return false;
}
