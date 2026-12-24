/** Calendar arithmetic is local-date arithmetic, never a subtraction of 24 hours. */
export function localDateFormatter(timezone: string): (now: number) => string {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return now => {
    const parts = format.formatToParts(now);
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(entry => entry.type === type)!.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  };
}
