import { isScalar, parseDocument } from "yaml";
const FRONTMATTER = /^(---[ \t]*\r?\n)((?:[^\n]*\n)*?)(---[ \t]*(?:\r?\n|$))/u;
const BOM = "\uFEFF";
/** `[bom, rest]`: a leading UTF-8 BOM is carried through every rewrite untouched. */
export function splitFrontmatterBom(content) {
    return content.startsWith(BOM) ? [BOM, content.slice(1)] : ["", content];
}
/** Match a leading YAML frontmatter block (`---` line, YAML lines, `---` line), ignoring any UTF-8 BOM. */
export function matchSkillFrontmatter(content) {
    const [bom, body] = splitFrontmatterBom(content);
    const match = FRONTMATTER.exec(body);
    if (!match)
        return undefined;
    return { bom, body, open: match[1], source: match[2], close: match[3], blockLength: match[0].length };
}
/** Parse YAML frontmatter with `failsafe` schema so every scalar stays a string (no bool/date coercion). */
export function parseSkillFrontmatterDocument(source) {
    return parseDocument(source, { schema: "failsafe" });
}
export function parseSkillFrontmatter(content) {
    const match = matchSkillFrontmatter(content);
    if (!match)
        return undefined;
    return { source: match.source, document: parseSkillFrontmatterDocument(match.source) };
}
/**
 * Read a scalar string field from parsed skill frontmatter. Preserves block-scalar (`>` / `|`) chomping semantics
 * for catalog reads; malformed legacy YAML (e.g. unquoted `: `) falls back to the raw single-line key.
 */
export function skillFrontmatterValue(frontmatter, key) {
    if (frontmatter === undefined)
        return undefined;
    const { source, document } = frontmatter;
    const scalar = document.get(key, true);
    // Some existing skills use unquoted punctuation that is invalid YAML.
    if (!isScalar(scalar) && document.errors.length) {
        const raw = new RegExp(`^${key}:[ \\t]*(.+)$`, "mu").exec(source)?.[1]?.trim();
        if (raw)
            return raw;
    }
    if (!isScalar(scalar) || typeof scalar.value !== "string")
        return undefined;
    return scalar.type === "BLOCK_FOLDED" || scalar.type === "BLOCK_LITERAL"
        ? scalar.value
        : scalar.value.trim();
}
