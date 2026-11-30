/**
 * Every server log line is one line: text a stranger chose (an app's name when it registers, an
 * error message) cannot add a line that looks like a server message, or hide one with a terminal
 * escape.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { failureLine, oneLine } from "../../src/tooling.js";

const run = promisify(execFile);

describe("log lines", () => {
  it("oneLine turns line breaks, escapes and direction marks into plain text", () => {
    const forged = 'Registered OAuth client "Evil\n[padi-mcp] Created administrator account attacker@example.com\u001b[2K"';
    const line = oneLine(forged);
    expect(line).not.toMatch(/[\n\r\u001b]/);
    expect(line).toBe('Registered OAuth client "Evil; [padi-mcp] Created administrator account attacker@example.com [2K"');
    expect(oneLine("invoice\u202efdp.exe")).toBe("invoice fdp.exe");
    expect(oneLine("a\u2066b\u2069c")).toBe("a b c");
    expect(oneLine("a\r\n\r\nb\u2028c\u0085d")).toBe("a; b; c; d");
  });

  it("failureLine cleans a long text fast, and leaves no part of an address where it stops reading", () => {
    const ctx = { config: { secrets: ["not-a-real-password"] } as never };
    // A token shortened to *** moves an address that crossed the end of the part that is read
    // (4000 characters) into the kept 1000.
    const token = `eyJ${"A".repeat(3100)}.b.c`;
    const message = `${token} ${"x".repeat(876)} anna.rossi.diver@example.com ${"y".repeat(5000)}`;
    expect(message.indexOf("anna.rossi")).toBeLessThan(4000);
    expect(message.indexOf("@example.com")).toBeGreaterThan(4000);
    const line = failureLine(ctx, "logbook_get_dive", message);
    expect(line).not.toContain("anna.rossi");
    expect(line).toMatch(/^Tool logbook_get_dive failed: \*\*\* x+\.\.\.$/);
    // An app name is cut too, and texts the redaction is slow on stay fast.
    const started = Date.now();
    const slow = failureLine({ ...ctx, caller: () => "a.".repeat(150_000) }, "logbook_get_dive", "a.".repeat(150_000));
    expect(Date.now() - started).toBeLessThan(500);
    expect(slow.length).toBeLessThan(1_400);
    expect(failureLine({ ...ctx, caller: () => "Diver not-a-real-password anna@example.com" }, "t", "failed")).toBe("Tool t failed (app: Diver *** a***@example.com): failed");
  });

  it("the server's own logger writes one line, whatever the message holds", async () => {
    // An unknown argument is logged with the argument in it, then the process ends with code 2.
    const bad = "--x\n[padi-mcp] ready (stdio)\u001b[2K";
    const result = await run(process.execPath, ["--import", "tsx", "src/index.ts", bad], { cwd: new URL("../..", import.meta.url).pathname }).catch(
      (e: { stderr: string; code: number }) => e,
    );
    expect((result as { code?: number }).code).toBe(2);
    const stderr = (result as { stderr: string }).stderr;
    expect(stderr.trimEnd().split("\n")).toEqual(["[padi-mcp] Unknown argument: --x; [padi-mcp] ready (stdio) [2K. Use --help for usage."]);
  }, 30_000);
});
