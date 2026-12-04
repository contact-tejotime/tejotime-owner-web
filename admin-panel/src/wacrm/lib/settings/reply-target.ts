export const REPLY_TARGET_MIN = 1;
export const REPLY_TARGET_MAX = 1440;

/** The auto-reply's own delay (0051): 0 sends it right after the store's message. */
export const AUTO_REPLY_DELAY_MIN = 0;

export function parseReplyTarget(raw: string, min: number = REPLY_TARGET_MIN): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= min && value <= REPLY_TARGET_MAX ? value : null;
}
