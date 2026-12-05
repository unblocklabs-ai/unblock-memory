import type { JsonSchemaObject } from "@unblocklabs/ooda-sdk";
/** Transport-only placeholders. The original tool schemas still own execution validation. */
export declare function oodaToolSchema(schema: JsonSchemaObject, name: string): JsonSchemaObject;
export declare function normalizeOodaToolInput(name: string, schema: JsonSchemaObject, input: Record<string, unknown>): Record<string, unknown>;
