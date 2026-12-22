export const replyOrigins = new Set(['human', 'task_notification']);

// Some teams open every reply with a bare role tag line (e.g. "team-recorder"); skip it for the preview.
const roleTag = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+:?$/;
const clean = line => line.trim().replace(/^[#>\-*\s]+/, '').replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim();

export function replyPreview(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/).map(clean).filter(Boolean);
  const line = lines.find(l => !roleTag.test(l)) ?? lines[0];
  if (!line) return null;
  const chars = Array.from(line);
  return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : line;
}
