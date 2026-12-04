import { DEFAULTS } from "./defaults.js";
const HEADER = /^<!-- loggie:meeting:v1 (\{[^\n]*\}) -->\n/u;
const SPEAKER = /^\*\*Speaker: ("(?:[^"\\\r\n]|\\.)*")\*\*\n/gmu;
/** `Label: speech` transcript lines; the label is at most `DEFAULTS.loggie.maxSpeakerLabelChars` (`0` = unlimited). */
const maxLabel = DEFAULTS.loggie.maxSpeakerLabelChars;
const SPEECH_LINE = new RegExp(`^([^:\\n]${maxLabel > 0 ? `{1,${maxLabel}}` : "+"}):[ \\t]+(.*)$`, "u");
function record(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
export function projectLoggieMessage(text, accountId) {
    const header = HEADER.exec(text);
    if (header) {
        let value;
        try {
            value = JSON.parse(header[1]);
        }
        catch {
            return undefined;
        }
        const meta = record(value);
        if (!meta || typeof meta.accountId !== "string" || typeof meta.workspaceId !== "string" ||
            typeof meta.meetingId !== "string" || typeof meta.contentHash !== "string" ||
            !["complete", "truncated", "unavailable"].includes(String(meta.completeness)) ||
            (accountId !== undefined && meta.accountId !== accountId))
            return undefined;
        return {
            text: text.slice(header[0].length),
            key: JSON.stringify([meta.accountId, meta.workspaceId, meta.meetingId, meta.externalId ?? null]),
            hash: meta.contentHash,
            sequence: typeof meta.sequence === "number" && Number.isSafeInteger(meta.sequence) && meta.sequence >= 0 ? meta.sequence : undefined,
            complete: meta.completeness === "complete",
        };
    }
    // Only accept the old producer's exact envelope and a complete JSON payload.
    if (!text.startsWith("Loggie meeting transcript ready: "))
        return undefined;
    const delimiter = "\nTranscript Detail:\n";
    const at = text.indexOf(delimiter);
    if (at < 0)
        return undefined;
    let value;
    try {
        value = JSON.parse(text.slice(at + delimiter.length));
    }
    catch {
        return undefined;
    }
    const transcript = record(record(value)?.transcript);
    if (!transcript || typeof transcript.text !== "string")
        return undefined;
    const names = Array.isArray(transcript.participants) ? transcript.participants.flatMap(item => {
        const name = record(item)?.name;
        return typeof name === "string" && name.trim() ? [name.trim()] : [];
    }) : [];
    const raw = transcript.text.trim();
    const speech = raw === "[No transcript provided]" ? "" : raw;
    const blocks = [];
    let speaker = "Unattributed";
    let lines = [];
    const flush = () => {
        const content = lines.join("\n").trim();
        if (content)
            blocks.push(`**Speaker: ${JSON.stringify(speaker)}**\n` + content.split("\n").map(line => `> ${line}`).join("\n"));
        lines = [];
    };
    for (const line of speech.replace(/\r\n?/gu, "\n").split("\n")) {
        const match = SPEECH_LINE.exec(line);
        const label = match?.[1]?.trim();
        const recognized = label && (names.some(name => label === name || label.startsWith(`${name} [`)) ||
            /^(?:Speaker|Person)\s+[\p{L}\d]+(?:\s|$)/u.test(label) ||
            /^[\p{Lu}\p{Lt}][\p{L}'’.-]+(?:\s+[\p{Lu}\p{Lt}][\p{L}'’.-]+)+(?:\s*\[.*\])?$/u.test(label));
        if (match && recognized) {
            flush();
            speaker = label;
            lines.push(match[2]);
        }
        else
            lines.push(line);
    }
    flush();
    const sections = [speech ? `## Transcript\n\n${blocks.join("\n\n")}` : "Transcript status: unavailable. No verbatim speech was supplied."];
    for (const [key, title] of [["summary", "Summary (generated)"], ["outline", "Outline (generated)"]]) {
        const content = transcript[key];
        if (typeof content === "string" && content.trim())
            sections.push(`## ${title}\n\n${content.trim().split(/\r?\n/u).map(line => `> ${line}`).join("\n")}`);
    }
    const title = text.split("\n")[0].slice("Loggie meeting transcript ready: ".length);
    const date = /^Meeting Date: (.*)$/mu.exec(text.slice(0, at))?.[1];
    return { text: `# Meeting: ${title}\n\n${date ? `Meeting date: ${date}\n\n` : ""}${sections.join("\n\n")}`, complete: false };
}
/** Index speaker spans and revision annotations once for the Loggie document, in source coordinates. */
export function indexMeetingPassages(content) {
    const markers = [...content.matchAll(SPEAKER)].flatMap(match => {
        try {
            const speaker = JSON.parse(match[1]);
            return typeof speaker === "string" ? [{ start: match.index, header: match[0].trimEnd() }] : [];
        }
        catch {
            return [];
        }
    });
    const ranges = markers.map(marker => {
        let end = marker.start + marker.header.length + 1;
        while (content[end] === ">") {
            const newline = content.indexOf("\n", end);
            end = newline < 0 ? content.length : newline + 1;
        }
        return { ...marker, end };
    });
    const revisions = [];
    let previous;
    for (const match of content.matchAll(/^(?:## User — |Transcript revision \d+ \(superseded by revision \d+\)\.$)/gmu)) {
        if (match[0].startsWith("## User")) {
            if (previous)
                previous.end = match.index;
            previous = undefined;
        }
        else if (!previous) {
            previous = { start: match.index + match[0].length, end: content.length + 1, annotation: match[0] };
            revisions.push(previous);
        }
    }
    const findAt = (spans, position) => {
        let low = 0, high = spans.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (spans[mid].start <= position)
                low = mid + 1;
            else
                high = mid;
        }
        return low - 1;
    };
    return {
        annotation(position) {
            const revision = revisions[findAt(revisions, position)];
            return revision && position < revision.end ? revision.annotation : undefined;
        },
        speaker(position, end = position) {
            const first = findAt(ranges, position);
            if (first < 0 || ranges[first].end <= position)
                return undefined;
            let last = first;
            while (ranges[last].end < end && ranges[last + 1] && !content.slice(ranges[last].end, ranges[last + 1].start).trim())
                last++;
            if (ranges[last].end < end && content.slice(ranges[last].end, end).trim())
                return undefined;
            const prev = ranges[first - 1], next = ranges[last + 1];
            return {
                header: ranges[first].header,
                start: ranges[first].start,
                message: { start: ranges[first].start, end: Math.max(end, ranges[last].end) },
                turn: {
                    start: prev && !content.slice(prev.end, ranges[first].start).trim() ? prev.start : ranges[first].start,
                    end: next && !content.slice(ranges[last].end, next.start).trim() ? next.end : Math.max(end, ranges[last].end),
                },
            };
        },
    };
}
