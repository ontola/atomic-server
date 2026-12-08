/** Cuts `text` to `cap` characters and says how much was cut. */
export function truncate(text, cap) {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n[output truncated: ${text.length - cap} more characters not shown]`;
}
