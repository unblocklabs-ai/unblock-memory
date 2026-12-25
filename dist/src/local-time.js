/** Dependency-free timezone and local-date utilities shared by workers and core plugin wiring. */
export function resolveTimezone(configured) {
    if (configured) {
        try {
            new Intl.DateTimeFormat("en-US", { timeZone: configured }).format();
            return configured;
        }
        catch {
            // OpenClaw normally validates this; use the host timezone for stale config.
        }
    }
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
/** Calendar arithmetic is local-date arithmetic, never a subtraction of 24 hours. */
export function localDateFormatter(timezone) {
    const format = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    });
    return now => {
        const parts = format.formatToParts(now);
        const part = (type) => parts.find(p => p.type === type).value;
        return `${part("year")}-${part("month")}-${part("day")}`;
    };
}
