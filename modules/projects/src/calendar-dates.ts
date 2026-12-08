/** Date-only arithmetic stays independent of browser timezone and DST. */
export function monthDays(month: string) {
  const first = new Date(`${month}-01T12:00:00Z`);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || Number.isNaN(first.getTime()))
    throw new Error("Invalid calendar month");
  first.setUTCDate(first.getUTCDate() - ((first.getUTCDay() + 6) % 7));
  return Array.from({ length: 42 }, (_, index) => {
    const day = new Date(first);
    day.setUTCDate(day.getUTCDate() + index);
    return day.toISOString().slice(0, 10);
  });
}
export function shiftMonth(month: string, by: number) {
  const day = new Date(`${month}-01T12:00:00Z`);
  day.setUTCMonth(day.getUTCMonth() + by);
  return day.toISOString().slice(0, 7);
}
export function dateLabel(day: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat(undefined, {
    ...options,
    timeZone: "UTC",
  }).format(new Date(`${day.length === 7 ? `${day}-01` : day}T12:00:00Z`));
}
