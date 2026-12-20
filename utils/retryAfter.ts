/** Normalize delay-seconds or an HTTP date without accepting arbitrary Date.parse input. */
export function retryAfterDeadline(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const deadline = Date.now() + Number(text) * 1000;
    return Number.isSafeInteger(deadline) ? deadline : undefined;
  }
  // Accept the three HTTP-date formats, but reject Date.parse's permissive
  // normalization of impossible dates (e.g. February 30 becoming March 2).
  const match = text.match(/^[A-Za-z]{3}, (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/) ??
    text.match(/^[A-Za-z]+, (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/);
  const asctime = text.match(/^[A-Za-z]{3} ([A-Za-z]{3}) +([\d]{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/);
  const parts = match ? match.slice(1) : asctime
    ? [asctime[2], asctime[1], asctime[6], asctime[3], asctime[4], asctime[5]] : undefined;
  if (!parts) return undefined;
  const [day, month, year, hours, minutes, seconds] = parts;
  const monthIndex = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(month);
  // HTTP asctime dates imply GMT, unlike JavaScript's timezone-less parser.
  const deadline = Date.parse(asctime ? `${text} GMT` : text);
  if (!Number.isFinite(deadline)) return undefined;
  const date = new Date(deadline);
  return date.getUTCDate() === Number(day) && date.getUTCMonth() === monthIndex &&
    (year.length === 2 ? date.getUTCFullYear() % 100 : date.getUTCFullYear()) === Number(year) &&
    date.getUTCHours() === Number(hours) && date.getUTCMinutes() === Number(minutes) &&
    date.getUTCSeconds() === Number(seconds) ? deadline : undefined;
}
