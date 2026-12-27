// Bridge to the Android shell (window.AndroidBridge) with a plain-browser fallback.
const B = typeof window !== 'undefined' ? window.AndroidBridge : null;
export const isNative = !!B;

const pendingSaves = new Map();
if (typeof window !== 'undefined') {
  window.__nativeSaveResult = (r) => {
    const p = pendingSaves.get(r.id);
    if (p) { pendingSaves.delete(r.id); p(r); }
  };
}

function toBase64(bytes) {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  return btoa(s);
}

/**
 * Hands a generated file to the user. action: 'save' (pick a location) or 'share'.
 * Resolves with {ok, message}.
 */
export async function saveFile(name, mime, bytes, action = 'save', onProgress) {
  if (B) {
    const id = B.saveBegin(name, mime);
    if (!id) return { ok: false, message: 'storage' };
    const chunk = 384 * 1024; // multiple of 3: chunks concatenate cleanly
    try {
      for (let o = 0; o < bytes.length; o += chunk) {
        // The shell answers false when a chunk could not be written (storage full).
        if (B.saveChunk(id, toBase64(bytes.subarray(o, Math.min(bytes.length, o + chunk)))) === false) throw new Error('storage');
        if (onProgress) onProgress(Math.min(1, (o + chunk) / bytes.length));
        // Yield so the UI stays responsive for large files.
        if ((o / chunk) % 8 === 7) await new Promise((r) => setTimeout(r, 0));
      }
    } catch (e) {
      try { B.saveAbort(id); } catch (e2) { /* ignore */ }
      return { ok: false, message: e && e.message === 'storage' ? 'storage' : String(e) };
    }
    return new Promise((resolve) => {
      pendingSaves.set(id, resolve);
      B.saveEnd(id, action);
    });
  }
  const blob = new Blob([bytes], { type: mime });
  if (action === 'share' && navigator.canShare) {
    try {
      const file = new File([blob], name, { type: mime });
      if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return { ok: true }; }
    } catch (e) {
      if (e && e.name === 'AbortError') return { ok: false, message: 'cancelled' };
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return { ok: true };
}

/** Files handed to the app from outside ("Open with", share). cb({name, url, size}) */
export function onNativeImport(cb) {
  if (typeof window === 'undefined') return;
  window.__nativeImport = cb;
  if (B && B.getPendingImport) {
    try {
      // The shell queues files it was opened with; the last one wins.
      for (let s = B.getPendingImport(); s; s = B.getPendingImport()) cb(JSON.parse(s));
    } catch (e) { /* ignore */ }
  }
}

export function setBackHandler(fn) { if (typeof window !== 'undefined') window.__nativeBack = fn; }
export function haptic(kind) { try { if (B && B.haptic) B.haptic(kind); } catch (e) { /* ignore */ } }
export function keepScreenOn(on) { try { if (B && B.keepScreenOn) B.keepScreenOn(!!on); } catch (e) { /* ignore */ } }
export function appInfo() {
  try { if (B && B.getAppInfo) return JSON.parse(B.getAppInfo()); } catch (e) { /* ignore */ }
  return null;
}
