/**
 * Helpers for registering MCP tools with consistent error handling, read-only gating and
 * JSON output.
 */

import type { CallToolResult, McpServer, StandardSchemaWithJSON, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { countInputElements, MAX_TOOL_INPUT_ELEMENTS, onRefusedToolCall } from "./mcp-transport.js";
import { describeError, redact, redactForLog, UserFacingError } from "./util/errors.js";

export type ZodShape = Record<string, z.ZodType>;

export interface ToolContext {
  server: McpServer;
  config: AppConfig;
  log: (message: string) => void;
  /** Called after every tool call (used for the per-user activity log in web mode). */
  onToolCall?: (tool: string, ok: boolean, durationMs: number) => void;
  /** Called before every tool call; throwing turns the call into a tool error (e.g. "connect PADI first"). */
  beforeToolCall?: (tool: string) => void;
  /** The AI app that makes the calls, for log lines about failures (asked only when one fails). */
  caller?: () => string | undefined;
}

/** The longest error text in a log line: messages can repeat what the app sent (an argument's name). */
const MAX_LOGGED_ERROR = 1000;

/** The longest app name in a log line: the client chose it (its name, or the host it returns to). */
const MAX_LOGGED_APP = 300;

/**
 * Text for one log line: every kind of line break (with the spaces around it) becomes "; ", and
 * other control characters (CR, ESC, tab: they could fake or hide lines in a terminal) a space,
 * as do the marks that reverse the direction of text (they can make a line read differently).
 * Linear time: it runs on text an AI app or a stranger chose.
 */
export function oneLine(text: string): string {
  return text
    .split(/\r\n|[\n\r\u0085\u2028\u2029]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join("; ")
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ");
}

/**
 * A text an app chose, for a log line: secrets and e-mail addresses out first (a cut could split
 * one), then cut after max characters. redactForLog takes quadratic time on some such texts (300 KB
 * of "a." took 90 s), so it reads at most 4 * max characters, the room past max being for what it
 * shortens; the word that read stops in is left out, as it could be part of an address.
 */
function cleanedForLog(text: string, max: number, secrets: readonly string[]): string {
  let read = text;
  if (text.length > 4 * max) {
    let end = 4 * max;
    while (end > 0 && !/\s/.test(text[end - 1]!)) end--;
    read = text.slice(0, end).trimEnd();
  }
  const out = redactForLog(read, secrets);
  return out.length > max || read.length < text.length ? `${out.slice(0, max)}...` : out;
}

/**
 * "Tool logbook_get_dive failed (app: Claude): ..." on one line, the error cut after
 * MAX_LOGGED_ERROR characters. Log lines must not hold secrets or e-mail addresses either.
 */
export function failureLine(ctx: Pick<ToolContext, "caller" | "config">, tool: string, message: string): string {
  const app = ctx.caller?.();
  const secrets = ctx.config.secrets;
  return oneLine(`Tool ${tool} failed${app ? ` (app: ${cleanedForLog(app, MAX_LOGGED_APP, secrets)})` : ""}: ${cleanedForLog(message, MAX_LOGGED_ERROR, secrets)}`);
}

/** Deeper than any tool's arguments go: below this, values are passed on as they are. */
const MAX_ARGUMENT_DEPTH = 32;

/** More list items than any tool takes: longer lists are not repaired (the work stays small). */
const MAX_REPAIRED_ITEMS = 1000;

/** Longer texts are never repaired: no number, option or list a tool takes is this long. */
const MAX_REPAIRED_TEXT = 64 * 1024;

/** What separates the items of a list written as text: commas, semicolons, line breaks, also in Arabic, Chinese and Japanese. */
const LIST_SEPARATOR = /[,;\r\n\u0085\u2028\u2029\u060c\u061b\u3001\uff0c\uff1b]/;

/**
 * Some AI apps send null for every field they leave out (they make each field required and
 * nullable). In a tool where no field takes null, null can only mean "not given": such fields are
 * removed, at every depth. A null item of a list is a value, not a field left out, so it stays
 * (and fails).
 */
function withoutNulls(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object" || depth > MAX_ARGUMENT_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => withoutNulls(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => [k, withoutNulls(v, depth + 1)]),
  );
}

/** The schema inside .optional() and .nullable(), where an array or enum is found. */
function innerSchema(schema: z.ZodType): z.ZodType {
  let inner = schema;
  while (inner instanceof z.ZodOptional || inner instanceof z.ZodNullable) inner = inner.unwrap() as z.ZodType;
  return inner;
}

/** What a text could have meant: a number ("10"), true or false (any case), an enum value in its own case. */
function scalarCandidates(value: unknown, schema: z.ZodType): unknown[] {
  if (typeof value !== "string" || value.length > MAX_REPAIRED_TEXT) return [];
  const text = value.trim();
  const out: unknown[] = [];
  // A fraction must end in a digit other than 0: "11.000" or "13.0" is how some languages write
  // 11000 or 13,0, so reading it as 11 or 13 could act on another dive. Such a text stays
  // refused, as it was before these repairs; "1.5" is still read as 1.5.
  if (/^[+-]?\d+(\.\d*[1-9])?$/.test(text)) out.push(Number(text));
  if (/^(true|false)$/i.test(text)) out.push(text.toLowerCase() === "true");
  const base = innerSchema(schema);
  if (base instanceof z.ZodEnum) {
    const lower = text.toLowerCase();
    const option = base.options.find((o) => typeof o === "string" && o.toLowerCase() === lower);
    if (option !== undefined) out.push(option);
  }
  return out;
}

/** A list item as it is when the item schema accepts it, else the first reading of it that it accepts. */
function coerceItem(value: unknown, item: z.ZodType): unknown {
  if (item.safeParse(value).success) return value;
  return scalarCandidates(value, item).find((c) => item.safeParse(c).success) ?? value;
}

/**
 * What a value could have meant where a list is expected, each item read like a field ("14" as
 * 14). A text that starts with "[" is read only as a JSON array (or a Python-style one with single
 * quotes): anything else there is broken list syntax, and its parts would be broken items. Other
 * texts are split on commas or semicolons only when the parts cannot be anything else: numbers or
 * enum values. Free texts, such as equipment, are never split, as an item can hold a comma, and a
 * text with a list separator is not one item either ("Hood, Gloves" would be saved as one); a text
 * without one becomes a list of one. Long texts and long lists are not repaired, so the work stays small.
 */
function listCandidates(value: unknown, item: z.ZodType): unknown[] {
  const coerce = (items: unknown[]) => (items.length <= MAX_REPAIRED_ITEMS ? [items.map((v) => coerceItem(v, item))] : []);
  if (Array.isArray(value)) return coerce(value);
  if (typeof value !== "string") return [[coerceItem(value, item)]];
  if (value.length > MAX_REPAIRED_TEXT) return [];
  const text = value.trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    for (const json of text.includes("'") ? [text, text.replace(/'/g, '"')] : [text]) {
      try {
        const parsed: unknown = JSON.parse(json);
        if (Array.isArray(parsed)) return coerce(parsed);
      } catch {
        // Not JSON: the next reading, or none.
      }
    }
    return [];
  }
  const out: unknown[] = [];
  // At most one part more than the cap, so a long list is never cut into all its parts.
  const split = text.split(/[,;]/, MAX_REPAIRED_ITEMS + 1);
  // "3,013" or "1,440" (groups of three digits, no spaces) is how English writes 3013 or 1440:
  // read as the ids 3 and 13 it would name two other things. Like "11.000", it stays refused.
  const grouped = /^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(text);
  if (split.length > 1 && split.length <= MAX_REPAIRED_ITEMS && !grouped) {
    const parts = split.map((p) => p.trim()).filter(Boolean);
    const items = parts.map((p) => coerceItem(p, item));
    const bounded = items.every((i) => typeof i === "number") || innerSchema(item) instanceof z.ZodEnum;
    if (parts.length > 0 && bounded && items.every((i) => item.safeParse(i).success)) out.push(items);
  }
  if (!LIST_SEPARATOR.test(text)) out.push([coerceItem(text, item)]);
  return out;
}

/**
 * AI apps often send a value in a slightly wrong type: "10" for 10, "true" for true, one item
 * where a list is expected, "METRIC" for "metric". Each top-level field whose value fails its
 * schema gets the first reading of it that the schema accepts; a valid value is never changed.
 * Returns the same object when nothing could be repaired.
 */
function coerceFields(schema: z.ZodObject, args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const shape = schema.shape as Record<string, z.ZodType>;
  const out: Record<string, unknown> = { ...args };
  let changed = false;
  for (const [key, value] of Object.entries(args)) {
    const field = Object.hasOwn(shape, key) ? shape[key] : undefined;
    if (!(field instanceof z.ZodType) || field.safeParse(value).success) continue;
    const base = innerSchema(field);
    if (base instanceof z.ZodArray && typeof value === "string" && value.length <= MAX_REPAIRED_TEXT && !value.trim()) {
      // An empty text holds no item. A required list stays refused: a blank is no value for it.
      // An optional list becomes an empty list where one is allowed (no equipment: in
      // logbook_update_dive that clears the list, as an empty text clears notes), and is left out
      // where it is not.
      if (!field.safeParse(undefined).success) continue;
      if (field.safeParse([]).success) out[key] = [];
      else delete out[key];
      changed = true;
      continue;
    }
    const candidates = base instanceof z.ZodArray ? listCandidates(value, base.element as z.ZodType) : scalarCandidates(value, field);
    const fixed = candidates.find((c) => field.safeParse(c).success);
    if (fixed === undefined) continue;
    out[key] = fixed;
    changed = true;
  }
  return changed ? out : args;
}

/** A zod path as text: "training.skills[0]". */
function dotPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((acc, seg, i) => (i === 0 ? String(seg) : typeof seg === "number" ? `${acc}[${seg}]` : `${acc}.${String(seg)}`), "");
}

/** The problems with the arguments, one per line: "... at dive_id". */
function issuesText(issues: z.ZodError["issues"]): string {
  return issues.map((i) => (i.path.length ? `${i.message} at ${dotPath(i.path)}` : i.message)).join("\n");
}

/**
 * The arguments check of a tool. The SDK checks the arguments of a call against the tool's schema
 * before the tool's own code runs, and answers a mismatch itself ("Input validation error: ...").
 * This schema does that check, for two reasons. Such a call would be neither in the activity log
 * nor in the server log, so failures of AI apps that send wrong arguments would be invisible: they
 * are counted and logged like any other failed call. And common slips (null for a field left out,
 * a value in a slightly wrong type) cost the app a retry although their meaning is clear: they are
 * repaired first. When the repaired arguments still fail, the error is the one about the arguments
 * as the app sent them (without the nulls), so the app is told what was wrong with its own values.
 * The JSON Schema in tools/list is the zod schema's own.
 */
function argumentsSchema(ctx: ToolContext, name: string, schema: z.ZodObject): StandardSchemaWithJSON {
  const refuse = (text: string) => {
    ctx.log(failureLine(ctx, name, `Input validation error: Invalid arguments for tool ${name}: ${text}`));
    ctx.onToolCall?.(name, false, 0);
    // One issue without a path: the SDK shows its message as it is.
    return { issues: [{ message: text }] };
  };
  // Where a field takes null, null means something (logbook_update_dive: clear the field), so the
  // tool gets its nulls as sent: dropping only the ones its other fields refuse would let a call
  // from an app that sends null for every field it leaves out clear all the rest.
  const keepNulls = Object.values(schema.shape as Record<string, z.ZodType>).some((field) => field.safeParse(null).success);
  return {
    "~standard": {
      version: 1,
      vendor: "padi-mcp",
      jsonSchema: schema["~standard"].jsonSchema,
      validate: async (args: unknown) => {
        // Arguments over the size limit never get here: the SDK refuses them first (maxToolInputElements).
        const given = keepNulls ? args : withoutNulls(args);
        const parsed = await schema.safeParseAsync(given);
        if (parsed.success) return { value: parsed.data };
        const fixed = coerceFields(schema, given);
        // A repair can add elements (a text list becomes a list): the limit holds for it too.
        if (fixed !== given && countInputElements(fixed, MAX_TOOL_INPUT_ELEMENTS) <= MAX_TOOL_INPUT_ELEMENTS) {
          const repaired = await schema.safeParseAsync(fixed);
          if (repaired.success) return { value: repaired.data };
        }
        return refuse(issuesText(parsed.error.issues));
      },
    },
  };
}

export interface ToolSpec<Shape extends ZodShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: Shape;
  /** Mutating tools are not registered when the server runs in read-only mode. */
  kind: "read" | "write" | "destructive";
  idempotent?: boolean;
  /** Tool reaches a third party (for example, it sends a dive to a PADI Pro for verification). */
  openWorld?: boolean;
}

type Output<Shape extends ZodShape> = { [K in keyof Shape]: z.output<Shape[K]> };

export type ToolHandler<Shape extends ZodShape> = (args: Output<Shape>) => Promise<unknown>;

export function jsonResult(data: unknown): CallToolResult {
  if (isCallToolResult(data)) return data;
  const text = typeof data === "string" ? data : JSON.stringify(data, jsonReplacer, 2);
  return { content: [{ type: "text", text }] };
}

function isCallToolResult(data: unknown): data is CallToolResult {
  return (
    typeof data === "object" &&
    data !== null &&
    Array.isArray((data as { content?: unknown }).content) &&
    (data as { __raw?: boolean }).__raw === true
  );
}

/** Mark a value as an already-built tool result (e.g. with image or resource content). */
export function rawResult(result: CallToolResult): CallToolResult {
  return Object.assign(result, { __raw: true });
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Set) return [...value];
  if (value instanceof Map) return Object.fromEntries(value);
  if (value === undefined) return undefined;
  return value;
}

export function errorResult(error: unknown, secrets: readonly string[]): CallToolResult {
  const message = error instanceof UserFacingError ? error.message : `Error: ${describeError(error)}`;
  return { isError: true, content: [{ type: "text", text: redact(message, secrets) }] };
}

/** The tools registerTool registered on each server, with the context of each. */
const registeredTools = new WeakMap<McpServer, Map<string, ToolContext>>();

/**
 * The SDK refuses a call with too many argument elements before argumentsSchema runs: such calls
 * are counted and logged here like any failed call. Only calls to tools the server offers: a
 * made-up name is any text, of any length.
 */
function toolsOf(server: McpServer): Map<string, ToolContext> {
  const known = registeredTools.get(server);
  if (known) return known;
  const tools = new Map<string, ToolContext>();
  registeredTools.set(server, tools);
  onRefusedToolCall(server, (tool, text) => {
    const ctx = tools.get(tool);
    if (!ctx) return;
    ctx.log(failureLine(ctx, tool, text));
    ctx.onToolCall?.(tool, false, 0);
  });
  return tools;
}

export function registerTool<Shape extends ZodShape>(
  ctx: ToolContext,
  spec: ToolSpec<Shape>,
  handler: ToolHandler<Shape>,
): void {
  if (ctx.config.readOnly && spec.kind !== "read") return;
  toolsOf(ctx.server).set(spec.name, ctx);
  const annotations: ToolAnnotations = {
    title: spec.title,
    readOnlyHint: spec.kind === "read",
    destructiveHint: spec.kind === "destructive",
    idempotentHint: spec.idempotent ?? spec.kind === "read",
    openWorldHint: spec.openWorld ?? false,
  };
  ctx.server.registerTool(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      // Strict: a mistyped argument name (e.g. "occurence") is an error instead of being ignored,
      // which could otherwise fall back to a more destructive default.
      inputSchema: argumentsSchema(ctx, spec.name, z.strictObject(spec.inputSchema)),
      annotations,
    },
    // The SDK infers argument types from the schema; the handler is re-typed to keep call sites simple.
    (async (args: Output<Shape>) => {
      const started = Date.now();
      try {
        ctx.beforeToolCall?.(spec.name);
        const result = await handler(args);
        const out = jsonResult(result);
        delete (out as { __raw?: boolean }).__raw;
        ctx.onToolCall?.(spec.name, true, Date.now() - started);
        return out;
      } catch (error) {
        ctx.log(failureLine(ctx, spec.name, describeError(error)));
        ctx.onToolCall?.(spec.name, false, Date.now() - started);
        return errorResult(error, ctx.config.secrets);
      }
    }) as never,
  );
}
