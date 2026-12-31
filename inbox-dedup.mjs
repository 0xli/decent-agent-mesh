// Existing hashes remain readable; they also identify old texts in a replay burst.
export const HISTORY_MS = 48 * 60 * 60 * 1000;
export const SHORT_MS = 10 * 60 * 1000;
export const textKey = (sender, text) => {
  const s = `${sender}|${text}`; let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h.toString(36);
};

