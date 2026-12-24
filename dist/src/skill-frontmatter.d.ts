import { type Document } from "yaml";
export type SkillFrontmatterMatch = {
    bom: string;
    body: string;
    open: string;
    source: string;
    close: string;
    blockLength: number;
};
export type SkillFrontmatter = {
    source: string;
    document: Document;
};
/** `[bom, rest]`: a leading UTF-8 BOM is carried through every rewrite untouched. */
export declare function splitFrontmatterBom(content: string): [string, string];
/** Match a leading YAML frontmatter block (`---` line, YAML lines, `---` line), ignoring any UTF-8 BOM. */
export declare function matchSkillFrontmatter(content: string): SkillFrontmatterMatch | undefined;
/** Parse YAML frontmatter with `failsafe` schema so every scalar stays a string (no bool/date coercion). */
export declare function parseSkillFrontmatterDocument(source: string): Document;
export declare function parseSkillFrontmatter(content: string): SkillFrontmatter | undefined;
/**
 * Read a scalar string field from parsed skill frontmatter. Preserves block-scalar (`>` / `|`) chomping semantics
 * for catalog reads; malformed legacy YAML (e.g. unquoted `: `) falls back to the raw single-line key.
 */
export declare function skillFrontmatterValue(frontmatter: SkillFrontmatter | undefined, key: "name" | "description"): string | undefined;
