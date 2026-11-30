/**
 * Arguments as AI apps really send them: null for a field they leave out (clients that make
 * every field required and nullable), numbers and booleans as text, a single value or a text list
 * where the schema wants an array, enum values in another letter case, and the whole arguments
 * object as null or as JSON text. Everything runs on demo data or a local probe tool: nothing
 * reaches the network.
 */
import { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import { DemoRegistry } from "../../src/demo/index.js";
import { DemoLogbookStore } from "../../src/demo/logbook.js";
import { MAX_TOOL_INPUT_ELEMENTS } from "../../src/mcp-transport.js";
import { createMcpServer, createServices } from "../../src/server.js";
import { registerTool, type ToolContext } from "../../src/tooling.js";
import { hashPassword } from "../../src/web/crypto.js";
import { createWebApp, type WebApp } from "../../src/web/server.js";
import { connectClient, messagesOf } from "../helpers/mcp-client.js";
import { Browser, connectMcp, setBase, TestOAuthClient } from "../helpers/web-client.js";

const PASSWORD = "correct horse battery";
const ENV = { PADI_EMAIL: "diver.test@example.com", PADI_PASSWORD: "not-a-real-password", PADI_TIMEZONE: "Europe/Zurich" };
type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] };

const text = (res: unknown) => (res as ToolResult).content.map((c) => c.text ?? "").join("\n");

// Only connections to this file's own web server are allowed.
let ownPort = 0;
const blocked: string[] = [];
beforeAll(() => {
  const connect = net.Socket.prototype.connect;
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const opts = (typeof first === "object" && first ? first : { port: first }) as { port?: unknown };
    if (!ownPort || Number(opts.port) !== ownPort) {
      blocked.push(`connect ${String(opts.port)}`);
      throw new Error("Network blocked by the test");
    }
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  });
});
afterAll(() => {
  vi.restoreAllMocks();
  expect(blocked).toEqual([]);
});

/**
 * Calls a tool over the SDK's stdio entry, as an AI app that runs the server locally does: the
 * arguments go as JSON text, so a test can send what JSON.stringify cannot write.
 */
function stdioCaller(build: () => McpServer) {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiting = new Map<number, (message: { result?: ToolResult; error?: unknown }) => void>();
  let buffered = "";
  output.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let nl: number;
    while ((nl = buffered.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffered.slice(0, nl)) as { id: number; result?: ToolResult; error?: unknown };
      buffered = buffered.slice(nl + 1);
      waiting.get(message.id)?.(message);
    }
  });
  serveStdio(build, { transport: new StdioServerTransport(input, output) });
  let id = 0;
  /** args: the arguments, or their JSON text. */
  return (name: string, args: Record<string, unknown> | string) =>
    new Promise<{ result?: ToolResult; error?: unknown }>((resolve) => {
      waiting.set(++id, resolve);
      const json = typeof args === "string" ? args : JSON.stringify(args);
      input.write(`{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":${JSON.stringify(name)},"arguments":${json}}}\n`);
    });
}

/**
 * Tools that answer with the arguments they received, with the same kinds of fields as the real
 * tools: so a test sees exactly what reached the tool's code. "probe" has no field that takes
 * null (like logbook_list_dives); "patch" has some (like logbook_update_dive, where null clears).
 */
async function probe(hooks: Pick<ToolContext, "onToolCall"> = {}, logs: string[] = []) {
  const build = () => {
    const server = new McpServer({ name: "probe", version: "1.0.0" }, { capabilities: { tools: {} }, maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS });
    const ctx: ToolContext = { server, config: { secrets: [], readOnly: false } as never, log: (m) => logs.push(m), ...hooks };
    registerProbes(ctx);
    return server;
  };
  const client = await connectClient(build());
  const overStdio = stdioCaller(build);
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as ToolResult;
  const echo = async (name: string, args: Record<string, unknown>) => {
    const res = await call(name, args);
    if (res.isError) throw new Error(text(res));
    return JSON.parse(text(res)) as Record<string, unknown>;
  };
  const refused = async (name: string, args: Record<string, unknown>) => {
    const res = await call(name, args);
    expect(res.isError).toBe(true);
    return text(res);
  };
  return {
    client,
    /** The arguments the tool received. */
    echo: (args: Record<string, unknown>) => echo("probe", args),
    /** The error text of a call that must fail. */
    refused: (args: Record<string, unknown>) => refused("probe", args),
    patch: (args: Record<string, unknown>) => echo("patch", args),
    patchRefused: (args: Record<string, unknown>) => refused("patch", args),
    /** The error text of a call over stdio that the SDK refuses before the arguments check runs. */
    refusedOverStdio: async (args: Record<string, unknown> | string) => {
      const { result } = await overStdio("probe", args);
      expect(result?.isError).toBe(true);
      expect(text(result)).toMatch(/^Invalid arguments for tool probe: /);
      return text(result);
    },
  };
}

function registerProbes(ctx: ToolContext): void {
  registerTool(
    ctx,
    {
      name: "probe",
      title: "Probe",
      description: "Echo the arguments",
      kind: "read",
      inputSchema: {
        dive_id: z.number().int().positive().optional(),
        dive_ids: z.array(z.number().int().positive()).min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        names: z.array(z.string()).optional(),
        equipment: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
        minutes: z.array(z.number().min(0)).optional(),
        days: z.array(z.enum(["mo", "tu", "we"])).optional(),
        unread: z.boolean().optional(),
        confirm: z.literal(true).optional(),
        units: z.enum(["auto", "metric", "imperial"]).optional(),
        title: z.string().optional(),
        training: z.object({ course: z.string().optional(), log_number: z.number().optional(), extra: z.object({ note: z.string().optional() }).optional() }).optional(),
      },
    },
    async (args) => args,
  );
  registerTool(
    ctx,
    {
      name: "patch",
      title: "Patch",
      description: "Echo the arguments; null clears a field",
      kind: "read",
      inputSchema: {
        dive_id: z.number().int().positive(),
        title: z.string().min(1).optional(),
        notes: z.string().nullable().optional(),
        max_depth: z.number().min(0).nullable().optional(),
        equipment: z.array(z.string().trim().min(1).max(50)).max(20).nullable().optional(),
        units: z.enum(["auto", "metric", "imperial"]).optional(),
      },
    },
    async (args) => args,
  );
}

describe("null means not given", () => {
  it("drops null fields at every depth, but not null items of a list", async () => {
    const calls: [string, boolean][] = [];
    const p = await probe({ onToolCall: (tool, ok) => calls.push([tool, ok]) });
    expect(await p.echo({ dive_id: null, limit: null, names: null, units: null, title: "Hi" })).toEqual({ title: "Hi" });
    expect(await p.echo({ training: { course: null, log_number: 3, extra: { note: null } } })).toEqual({ training: { log_number: 3, extra: {} } });
    // A list item is a value, not a field left out: null there is still wrong.
    expect(await p.refused({ minutes: [15, null] })).toMatch(/expected number, received null at minutes\[1\]/);
    expect(calls).toEqual([
      ["probe", true],
      ["probe", true],
      ["probe", false],
    ]);
  });

  it("keeps every null as sent in a tool where a field takes null", async () => {
    const p = await probe();
    expect(await p.patch({ dive_id: 1, notes: null, max_depth: null, equipment: null })).toEqual({ dive_id: 1, notes: null, max_depth: null, equipment: null });
    // title cannot be cleared: its null is refused, and so is the whole call, so the other nulls
    // (from an app that sends null for every field it leaves out) clear nothing.
    expect(await p.patchRefused({ dive_id: 1, title: null, notes: null, max_depth: 20 })).toMatch(/expected string, received null at title/);
    expect(await p.patchRefused({ dive_id: 1, units: null })).toMatch(/at units/);
  });
});

describe("common type slips", () => {
  it("reads numbers and booleans sent as text", async () => {
    const p = await probe();
    expect(await p.echo({ dive_id: "14", limit: " 10 ", unread: "TRUE", confirm: "true" })).toEqual({ dive_id: 14, limit: 10, unread: true, confirm: true });
    expect(await p.echo({ unread: "False" })).toEqual({ unread: false });
  });

  it("turns a single value, a JSON array text or a text list into a list", async () => {
    const p = await probe();
    expect(await p.echo({ dive_ids: 14 })).toEqual({ dive_ids: [14] });
    expect(await p.echo({ dive_ids: "14" })).toEqual({ dive_ids: [14] });
    expect(await p.echo({ dive_ids: "13, 14;15" })).toEqual({ dive_ids: [13, 14, 15] });
    expect(await p.echo({ dive_ids: "[13,14]" })).toEqual({ dive_ids: [13, 14] });
    expect(await p.echo({ dive_ids: ["13", 14] })).toEqual({ dive_ids: [13, 14] });
    expect(await p.echo({ minutes: 15 })).toEqual({ minutes: [15] });
    expect(await p.echo({ minutes: "15, 1440" })).toEqual({ minutes: [15, 1440] });
    expect(await p.echo({ days: "MO; tu" })).toEqual({ days: ["mo", "tu"] });
    expect(await p.echo({ days: "We" })).toEqual({ days: ["we"] });
    expect(await p.echo({ equipment: "Hood" })).toEqual({ equipment: ["Hood"] });
    expect(await p.echo({ equipment: '["Hood", "Gloves"]' })).toEqual({ equipment: ["Hood", "Gloves"] });
    // A Python-style list: single quotes read as double quotes.
    expect(await p.echo({ equipment: "['Hood', 'Gloves']" })).toEqual({ equipment: ["Hood", "Gloves"] });
  });

  it("never reads a free text with a list separator as items: neither split nor one item", async () => {
    const p = await probe();
    // Split, an item that holds a comma would be cut; whole, "Hood, Gloves" would be saved as one item.
    for (const equipment of ["Hood, Gloves", "Hood; Boots", "Hood,", "Hood\nGloves", "- Hood\r\n- Gloves", "Hood\uff0cGloves", "Hood\uff1bGloves", "\u5934\u5957\u3001\u624b\u5957", "Hood\u060c Gloves"]) {
      expect(await p.refused({ equipment }), equipment).toMatch(/expected array, received string at equipment/);
    }
    expect(await p.refused({ names: "Rossi, Family" })).toMatch(/expected array, received string at names/);
    expect(await p.echo({ names: "Rossi Family" })).toEqual({ names: ["Rossi Family"] });
    expect(await p.echo({ equipment: "Dive light" })).toEqual({ equipment: ["Dive light"] });
  });

  it("repairs fields that also take null", async () => {
    const p = await probe();
    expect(await p.patch({ dive_id: "7", max_depth: "18.5", equipment: "Hood" })).toEqual({ dive_id: 7, max_depth: 18.5, equipment: ["Hood"] });
    expect(await p.patch({ dive_id: 7, equipment: '["Hood", "Boots"]', units: "Imperial" })).toEqual({ dive_id: 7, equipment: ["Hood", "Boots"], units: "imperial" });
  });

  it("reads a decimal text as a number only when its fraction does not end in 0", async () => {
    const p = await probe();
    expect(await p.refused({ minutes: "1.50" })).toMatch(/at minutes/);
    // "11.000" is how some languages write 11000, and "13.0" is no whole number an app writes:
    // reading them as 11 or 13 could act on another dive, so they stay refused.
    for (const dive_id of ["11.000", "13.0", "1.", "+13.00"]) expect(await p.refused({ dive_id }), dive_id).toMatch(/at dive_id/);
    expect(await p.refused({ dive_ids: "11.000" })).toMatch(/at dive_ids/);
    expect(await p.refused({ minutes: "1.500" })).toMatch(/at minutes/);
    expect(await p.echo({ minutes: "1.5, 0.25" })).toEqual({ minutes: [1.5, 0.25] });
    expect(await p.echo({ dive_id: "13", dive_ids: "13, 14" })).toEqual({ dive_id: 13, dive_ids: [13, 14] });
  });

  it("never splits a number written with thousands commas into a list", async () => {
    const p = await probe();
    // "3,013" is how English writes 3013: read as ids 3 and 13 it would name two other dives.
    for (const dive_ids of ["3,013", "1,015", "12,345,678", "1,440.5"]) expect(await p.refused({ dive_ids }), dive_ids).toMatch(/at dive_ids/);
    expect(await p.refused({ minutes: "1,440" })).toMatch(/at minutes/);
    expect(await p.echo({ dive_ids: "13,14" })).toEqual({ dive_ids: [13, 14] });
    expect(await p.echo({ dive_ids: "13, 140" })).toEqual({ dive_ids: [13, 140] });
    expect(await p.echo({ dive_ids: "13;140" })).toEqual({ dive_ids: [13, 140] });
    expect(await p.echo({ dive_ids: "1,2,3" })).toEqual({ dive_ids: [1, 2, 3] });
    expect(await p.echo({ minutes: "15, 1440" })).toEqual({ minutes: [15, 1440] });
  });

  it("an empty text for a list means an empty list, or the list left out where an empty one is not allowed", async () => {
    const p = await probe();
    expect(await p.echo({ names: "", title: "Hi" })).toEqual({ names: [], title: "Hi" });
    expect(await p.echo({ names: "  ", equipment: " \t", minutes: "" })).toEqual({ names: [], equipment: [], minutes: [] });
    // dive_ids needs at least one: an empty text cannot be an empty list, so it is left out.
    expect(await p.echo({ dive_ids: "" })).toEqual({});
    expect(await p.patch({ dive_id: 1, equipment: "" })).toEqual({ dive_id: 1, equipment: [] });
  });

  it("does not turn list syntax that is not JSON into broken items", async () => {
    const p = await probe();
    for (const equipment of ["[Hood, Gloves]", "[Hood]", "['Hood', \"Gloves]"]) {
      expect(await p.refused({ equipment }), equipment).toMatch(/expected array, received string at equipment/);
    }
    expect(await p.refused({ dive_ids: "[13, 14" })).toMatch(/expected array, received string at dive_ids/);
    expect(await p.refused({ names: "[Home, Work]" })).toMatch(/expected array, received string at names/);
  });

  it("accepts an enum value in another letter case", async () => {
    const p = await probe();
    expect(await p.echo({ units: "METRIC" })).toEqual({ units: "metric" });
    expect(await p.echo({ units: "Imperial" })).toEqual({ units: "imperial" });
  });

  it("never changes a value that is already valid", async () => {
    const p = await probe();
    expect(await p.echo({ title: "42", equipment: ["Hood, Gloves"], names: ["Home, Work"] })).toEqual({
      title: "42",
      equipment: ["Hood, Gloves"],
      names: ["Home, Work"],
    });
    // A JSON text is a valid title.
    expect(await p.echo({ title: "[1,2]" })).toEqual({ title: "[1,2]" });
  });

  it("reports what the app sent when the call still fails", async () => {
    const logs: string[] = [];
    const calls: [string, boolean][] = [];
    const p = await probe({ onToolCall: (tool, ok) => calls.push([tool, ok]) }, logs);
    // dive_id alone could be read, limit cannot: the error is about the values as sent.
    const both = await p.refused({ dive_id: "14", limit: "ten" });
    expect(both).toMatch(/expected number, received string at dive_id/);
    expect(both).toMatch(/expected number, received string at limit/);
    // 500 is a number but too big: the error still names the text that was sent.
    expect(await p.refused({ limit: "500" })).toMatch(/expected number, received string at limit/);
    expect(await p.refused({ dive_ids: "0,1" })).toMatch(/expected array, received string at dive_ids/);
    expect(await p.refused({ units: "kelvin" })).toMatch(/at units/);
    expect(await p.refused({ unread: "yes" })).toMatch(/expected boolean, received string at unread/);
    // Unknown names are still refused.
    expect(await p.refused({ titel: "x" })).toMatch(/Unrecognized key: "titel"/);
    expect(calls.every(([, ok]) => !ok)).toBe(true);
    expect(logs).toHaveLength(calls.length);
    expect(logs[0]).toMatch(/^Tool probe failed: .*at dive_id/);
  });

  it("stays fast and safe on deeply nested or huge arguments", async () => {
    const p = await probe();
    // 100000 lists deep, as JSON text: too deep for JSON.stringify, not for an app that writes it.
    const deep = `{"title":${"[".repeat(100_000)}"x"${"]".repeat(100_000)}}`;
    const started = Date.now();
    expect(await p.refusedOverStdio(deep)).toMatch(/more than the maximum of 10000 elements/);
    expect(await p.refused({ dive_ids: Array.from({ length: 20_000 }, (_, i) => String(i + 1)).join(",") })).toMatch(/at dive_ids/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("refuses more than 10000 elements before any repair, and counts and logs the refusal", async () => {
    const calls: [string, boolean][] = [];
    const logs: string[] = [];
    const p = await probe({ onToolCall: (tool, ok) => calls.push([tool, ok]) }, logs);
    // The SDK refuses it before the arguments check, without running the tool.
    expect(await p.refusedOverStdio({ names: Array.from({ length: 10_001 }, () => "x") })).toBe(
      "Invalid arguments for tool probe: arguments contain more than the maximum of 10000 elements",
    );
    // 9502 elements as sent, 10501 once the text list of 1000 ids is a list: the limit holds for
    // the repaired arguments too, and the error is about what the app sent.
    const dive_ids = Array.from({ length: 1000 }, (_, i) => String(i + 1)).join(";");
    expect(await p.refused({ dive_ids, names: Array.from({ length: 9500 }, () => "x") })).toMatch(/expected array, received string at dive_ids/);
    expect(await p.echo({ dive_ids, names: Array.from({ length: 8000 }, () => "x") })).toMatchObject({ dive_ids: expect.arrayContaining([1000]) });
    expect(calls).toEqual([
      ["probe", false],
      ["probe", false],
      ["probe", true],
    ]);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toBe("Tool probe failed: Invalid arguments for tool probe: arguments contain more than the maximum of 10000 elements");
  });

  it("does no repair work on arguments near the 4 MB body limit", async () => {
    const p = await probe();
    // Each one is close to 4 MB as JSON. Built before the clock starts. Calls with too many
    // elements are refused by the SDK (maxToolInputElements); they go over stdio as JSON text.
    const tooMany = (args: Record<string, unknown>) => JSON.stringify(args);
    const huge: [Record<string, unknown> | string, RegExp][] = [
      [tooMany({ names: Array.from({ length: 1_300_000 }, () => ({})) }), /more than the maximum of 10000 elements/],
      [tooMany({ dive_ids: Array.from({ length: 1_300_000 }, () => "1") }), /more than the maximum of 10000 elements/],
      [tooMany({ title: "Hi", dive_id: null, list: Array.from({ length: 1_000_000 }, () => null) }), /more than the maximum of 10000 elements/],
      [{ names: "ab,".repeat(1_300_000) }, /expected array, received string at names/],
      [{ names: JSON.stringify(Array.from({ length: 900_000 }, () => "a")) }, /expected array, received string at names/],
      [{ dive_ids: "1,".repeat(2_000_000) }, /expected array, received string at dive_ids/],
      [{ limit: "9".repeat(4_000_000) }, /expected number, received string at limit/],
      [{ units: "x".repeat(4_000_000) }, /at units/],
    ];
    const times: number[] = [];
    for (const [args, error] of huge) {
      const started = performance.now();
      expect(await (typeof args === "string" ? p.refusedOverStdio(args) : p.refused(args))).toMatch(error);
      times.push(Math.round(performance.now() - started));
    }
    expect(times.reduce((a, b) => a + b, 0), `times: ${times.join(", ")} ms`).toBeLessThan(400);
  });
});

describe("real tools on demo data", () => {
  async function demo() {
    const config = loadConfig(ENV);
    const client = await connectClient(createMcpServer(config, createServices(config, { demo: new DemoLogbookStore() }), () => {}));
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as ToolResult;
      if (res.isError) throw new Error(`${name}: ${text(res)}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return JSON.parse(text(res)) as any;
    };
    const refused = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as ToolResult;
      expect(res.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      return text(res);
    };
    return { client, call, refused };
  }

  it("read tools with nulls and type slips", async () => {
    const { client, call } = await demo();
    const listed = await call("logbook_list_dives", { limit: "3", offset: null, log_type: null, status: null, sort: "Max_Depth", from: null, to: null, query: null, units: "Imperial" });
    expect(listed.dives).toHaveLength(3);
    expect(listed.units.depth).toBe("ft");
    expect(listed.dives[0].max_depth).toBeGreaterThanOrEqual(listed.dives[1].max_depth);
    const id = listed.dives[0].id as number;
    expect((await call("logbook_get_dive", { dive_id: String(id), units: null })).id).toBe(id);
    expect((await call("logbook_stats", { group_by: "YEAR", from: null, to: null })).count).toBeGreaterThan(0);
    const exported = (await client.callTool({ name: "logbook_export_dives", arguments: { format: "JSON", limit: "2", offset: null } })) as ToolResult;
    expect(exported.isError).toBeFalsy();
    expect(JSON.parse(exported.content[0]!.text!)).toMatchObject({ format: "json", count: 2 });
    expect(await call("logbook_set_units", { units: "METRIC" })).toMatchObject({ effective: "metric" });
  });

  it("logbook_create_dive and logbook_update_dive with type slips; null still clears", async () => {
    const { call, refused } = await demo();
    const created = await call("logbook_create_dive", {
      title: "Reef",
      date: "2026-11-01",
      location: "Lantern Reef",
      dive_type: "boat",
      max_depth: "18.5",
      bottom_time_min: "42",
      equipment: "Hood",
      notes: "Calm",
      surge: null,
    });
    expect(created).toMatchObject({ max_depth: 18.5, bottom_time_min: 42, equipment: ["Hood"], notes: "Calm" });
    // A list written as text is not saved as one item.
    expect(await refused("logbook_update_dive", { dive_id: created.id, equipment: "Hood, Gloves, Boots" })).toMatch(/expected array, received string at equipment/);
    const updated = await call("logbook_update_dive", { dive_id: String(created.id), max_depth: "20", equipment: '["Hood", "Gloves"]', notes: null });
    expect(updated).toMatchObject({ max_depth: 20, equipment: ["Hood", "Gloves"] });
    expect(updated.notes ?? null).toBeNull();
    // An empty text is an empty list: the equipment is cleared, as null clears it.
    expect((await call("logbook_update_dive", { dive_id: created.id, equipment: "" })).equipment ?? []).toEqual([]);
    // title cannot be cleared: a call that sends null for it is refused whole, and changes nothing.
    expect(await refused("logbook_update_dive", { dive_id: created.id, title: null, max_depth: 25, bottom_time_min: null })).toMatch(/expected string, received null at title/);
    expect(await call("logbook_get_dive", { dive_id: created.id })).toMatchObject({ title: "Reef", max_depth: 20, bottom_time_min: 42 });
    // As before, null is no value for units, which takes no null.
    expect(await refused("logbook_create_dive", { title: "T", date: "2026-11-01", location: "L", dive_type: "boat", max_depth: 10, bottom_time_min: 30, units: null })).toMatch(/at units/);
  });

  it("a required field sent as null is reported as missing", async () => {
    const { refused } = await demo();
    expect(await refused("logbook_get_dive", { dive_id: null })).toMatch(/expected number, received undefined at dive_id/);
  });
});

describe("over HTTP", () => {
  let web: WebApp;
  let server: Server;
  let base = "";
  const logs: string[] = [];
  const registry = new DemoRegistry();

  beforeAll(async () => {
    server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    ownPort = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${ownPort}`;
    setBase(base);
    web = await createWebApp({ publicUrl: new URL(base), host: "127.0.0.1", port: 0, dataDir: ":memory:", operator: {}, demo: registry, log: (m) => logs.push(m) });
    server.on("request", web.app);
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await web.close();
    registry.clear();
  });

  /** A signed-in app on a new account: a demo account, or one without a PADI connection. */
  async function connected(email: string, demo: boolean) {
    const hash = await hashPassword(PASSWORD);
    const user = demo ? web.ctx.store.createDemoUser(email, hash) : web.ctx.store.createUser(email, hash, false);
    const browser = new Browser();
    expect((await browser.login(email, PASSWORD)).status).toBe(303);
    const oauth = new TestOAuthClient(browser);
    const client = await connectMcp(oauth);
    return { user, client, token: oauth.savedTokens!.access_token, clientId: oauth.info!.client_id };
  }

  /** A raw JSON-RPC request, as an app that builds its own messages sends it. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function rpc(token: string, body: unknown): Promise<any> {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    // The answer is an SSE stream: a batch's answers may come as one event or one each.
    const messages = await messagesOf(res);
    return Array.isArray(body) ? messages.flat() : messages[0];
  }

  it("reads tools/call arguments sent as null or as JSON text", async () => {
    const { user, client, token } = await connected("demo@example.com", true);
    const nul = await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "padi_list_certifications", arguments: null } });
    expect(nul.error).toBeUndefined();
    expect(nul.result.isError).toBeFalsy();
    expect(JSON.parse(nul.result.content[0].text)).toHaveProperty("certifications");
    const json = await rpc(token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "logbook_list_dives", arguments: '{"limit": 2}' } });
    expect(JSON.parse(json.result.content[0].text).dives).toHaveLength(2);
    // Batches too, each message on its own.
    const batch = await rpc(token, [
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "padi_list_certifications", arguments: null } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "logbook_list_dives", arguments: '{"limit": 1}' } },
    ]);
    expect(batch.map((m: { id: number }) => m.id).sort()).toEqual([3, 4]);
    expect(batch.every((m: { result?: { isError?: boolean } }) => m.result && !m.result.isError)).toBe(true);
    expect(web.ctx.store.recentActivity(user.id, 10).filter((a) => a.ok)).toHaveLength(4);
    // A text that is not a JSON object is left to the SDK, as before.
    const list = await rpc(token, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "logbook_list_dives", arguments: "[1]" } });
    expect(list.error).toBeDefined();
    await client.close();
  });

  it("counts calls made before PADI is connected, and logs them with the app's name and no e-mail address", async () => {
    const { user, client } = await connected("new.diver@example.com", false);
    const publish = vi.spyOn(web.ctx.live, "publish");
    const res = (await client.callTool({ name: "logbook_list_dives", arguments: {} })) as ToolResult;
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("not connected yet");
    expect(web.ctx.store.recentActivity(user.id, 5)).toEqual([expect.objectContaining({ tool: "logbook_list_dives", ok: false })]);
    expect(publish).toHaveBeenCalledWith(user.id, expect.objectContaining({ tool: "logbook_list_dives", ok: false }));
    expect(logs.at(-1)).toMatch(/^Tool logbook_list_dives failed \(app: Claude\): PADI is not connected yet for n\*\*\*@example\.com/);
    // Wrong arguments before setup are counted too.
    await client.callTool({ name: "logbook_get_dive", arguments: { dive_id: "abc" } });
    expect(web.ctx.store.recentActivity(user.id, 5)).toHaveLength(2);
    expect(logs.at(-1)).toMatch(/^Tool logbook_get_dive failed \(app: Claude\): Input validation error: .*at dive_id$/);
    publish.mockRestore();
    await client.close();
  });

  it("names an app it does not recognize by the name it gave itself, or by its host, cut short and without e-mail addresses", async () => {
    const { client, clientId } = await connected("other.app@example.com", true);
    // What the client registered, changed in place: the access token stays valid.
    const row = () => web.ctx.store.db.prepare("SELECT data FROM oauth_clients WHERE client_id = ?").get(clientId) as { data: string };
    const change = (data: Record<string, unknown>) =>
      web.ctx.store.db.prepare("UPDATE oauth_clients SET data = ? WHERE client_id = ?").run(JSON.stringify({ ...JSON.parse(row().data), ...data }), clientId);
    const fail = async () => {
      await client.callTool({ name: "logbook_get_dive", arguments: { dive_id: "x" } });
      return logs.at(-1)!;
    };
    change({ client_name: `Diving helper ${"x".repeat(31)} alex.smith@example.com`, redirect_uris: ["https://helper.example/cb"] });
    const named = await fail();
    expect(named).toMatch(/^Tool logbook_get_dive failed \(app: "Diving helper x+ \.\.\.", not verified\): /);
    expect(named).not.toContain("alex.smith");
    // No name: the host it returns to; a huge one is cut, fast.
    const host = `${"a.".repeat(30_000)}example`;
    change({ client_name: undefined, redirect_uris: [`https://${host}/cb`] });
    const started = Date.now();
    const hosted = await fail();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(hosted).toMatch(/^Tool logbook_get_dive failed \(app: (a\.)+a?\.\.\.\): Input validation error: /);
    expect(hosted.length).toBeLessThan(1_500);
    await client.close();
  });
});
