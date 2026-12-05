import { nonBlank, record } from "./guards.js";
import { Check } from "typebox/value";
const blankString = { type: "string", pattern: "^\\s*$" };
const zero = { type: "integer", const: 0 };
const nil = { type: "null" };
const some = (schema, match) => match(schema) || !!schema.anyOf?.some(branch => some(branch, match));
const stringField = (field) => field.type === "string" ||
    typeof field.const === "string" || !!field.enum?.some(value => typeof value === "string");
const arrayField = (field) => field.type === "array";
const objectField = (field) => field.type === "object";
const positiveInteger = (field) => field.type === "integer" && (field.minimum ?? 0) > 0;
const acceptsNull = (schema) => some(schema, field => field.type === "null" ||
    (Array.isArray(field.type) && field.type.includes("null")) || field.const === null || !!field.enum?.includes(null));
function withAlternatives(schema, extras) {
    if (!extras.length)
        return schema;
    const { description, ...value } = schema;
    const variants = value.anyOf && Object.keys(value).length === 1 ? value.anyOf : [value];
    return { ...(description !== undefined && { description }), anyOf: [...variants, ...extras] };
}
function widen(schema, slot = false, branch = false) {
    const value = { ...schema };
    if (value.items) {
        value.items = widen(value.items);
        if (slot && some(value.items, stringField))
            value.items = withAlternatives(value.items, [blankString]);
    }
    if (value.anyOf)
        value.anyOf = value.anyOf.map(child => widen(child, slot, true));
    if (value.properties) {
        value.properties = Object.fromEntries(Object.entries(value.properties).map(([name, child]) => {
            const optional = !value.required?.includes(name);
            // The pinned dossier version is an integer constrained to one exact
            // value. Give its otherwise-empty object the same zero dummy as a cursor.
            const field = slot && name === "schemaVersion" && child.const === 1
                ? { ...child, type: "integer", minimum: 1 } : child;
            return [name, widen(field, optional || slot)];
        }));
    }
    if (!slot)
        return value;
    const extras = [];
    if (value.type === "string" && value.pattern === "\\S" && !value.minLength && !value.format)
        delete value.pattern;
    if (value.type === "integer" && value.minimum === 1 && value.const === undefined)
        value.minimum = 0;
    if (!branch && !acceptsNull(schema)) {
        if (typeof value.type === "string" && value.const === undefined && !value.enum && !value.anyOf)
            value.type = [value.type, "null"];
        else
            extras.push(nil);
    }
    if (!branch && some(schema, field => stringField(field) &&
        !!((field.pattern && field.pattern !== "\\S") || field.minLength || field.format || field.enum || field.const !== undefined)))
        extras.push(blankString);
    if (!branch && some(schema, field => positiveInteger(field) && (field.minimum !== 1 || field.const !== undefined)))
        extras.push(zero);
    if (arrayField(schema) && Number(value.minItems) > 0) {
        if (value.minItems === 1)
            delete value.minItems;
        else
            extras.push({ type: "array", maxItems: 0 });
    }
    if (objectField(schema) && value.required?.length)
        extras.push({ type: "object", maxProperties: 0 });
    return withAlternatives(value, extras);
}
/** Transport-only placeholders. The original tool schemas still own execution validation. */
export function oodaToolSchema(schema, name) {
    const widened = widen(schema);
    if (name === "memory_people_update" && widened.properties) {
        // Pi coerces both boolean types and boolean enum/const values. It checks,
        // but does not coerce, the operand of `not`.
        widened.properties.enabled = { not: { not: { anyOf: [{ type: "boolean" }, nil] } } };
    }
    if (name.startsWith("memory_events_") && widened.properties) {
        for (const key of ["limit", "maxChars", "maxEvents", "maxExcerptChars"]) {
            const property = widened.properties[key];
            if (property?.description)
                property.description = property.description.replace("0 = unlimited", "0 = configured default");
        }
    }
    return widened;
}
function empty(value) {
    if (value === null || value === 0 || (typeof value === "string" && !value.trim()))
        return true;
    if (Array.isArray(value))
        return value.every(item => typeof item === "string" && !item.trim());
    const object = record(value);
    return !!object && Object.values(object).every(empty);
}
function normalize(schema, input) {
    const value = record(input), fields = schema.properties;
    if (!fields || !value)
        return input;
    return Object.fromEntries(Object.entries(value).flatMap(([name, item]) => {
        if (!Object.hasOwn(fields, name))
            return [[name, item]];
        const field = fields[name], optional = !schema.required?.includes(name);
        const array = Array.isArray(item) ? field.items ? field : field.anyOf?.find(branch => branch.items) : undefined;
        if (array?.items && Array.isArray(item)) {
            const items = optional && some(array.items, stringField)
                ? item.filter(child => typeof child !== "string" || !!child.trim()) : item;
            if (optional && !items.length)
                return [];
            return [[name, items.map(child => normalize(array.items, child))]];
        }
        const object = record(item) ? field.properties ? field : field.anyOf?.find(branch => branch.properties) : undefined;
        if (optional && ((item === null && !acceptsNull(field)) ||
            (typeof item === "string" && !item.trim() && some(field, stringField)) ||
            (item === 0 && some(field, positiveInteger)) ||
            (object && Object.keys(record(item)).every(key => Object.hasOwn(object.properties, key)) && empty(item))))
            return [];
        const cleaned = object ? normalize(object, item) : item;
        if (optional && object && !Check(field, cleaned))
            throw new Error(`Invalid ${name}: incomplete or malformed object`);
        return [[name, cleaned]];
    }));
}
export function normalizeOodaToolInput(name, schema, input) {
    const args = record(normalize(schema, input)) ?? input;
    if (name === "deep_thought" && nonBlank(args.jobId))
        delete args.question;
    if (name.startsWith("memory_events_")) {
        for (const key of ["limit", "maxChars", "maxEvents", "maxExcerptChars"])
            if (args[key] === 0)
                delete args[key];
    }
    if (name === "memory_events_read") {
        if (args.toSeq === 0)
            delete args.toSeq;
        if (args.fromSeq === 0 && args.toSeq === undefined)
            delete args.fromSeq;
        if (!nonBlank(args.aroundMessageId))
            delete args.radius;
        // Two zero-filled position slots are inactive when another selector is
        // populated; a nonzero competing range is left for the reader to reject.
        if (args.fromPosition === 0 && args.toPosition === 0 &&
            (args.fromSeq !== undefined || args.toSeq !== undefined || args.aroundMessageId !== undefined)) {
            delete args.fromPosition;
            delete args.toPosition;
        }
    }
    return args;
}
