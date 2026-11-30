/**
 * Settings the web service checks when it starts, and the deploy files that feed them.
 */
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { VERSION } from "../../src/version.js";
import { operatorOverrides } from "../../src/web/accounts.js";
import { createWebApp, webOptionsFromEnv } from "../../src/web/server.js";

const env = (extra: Record<string, string>) => ({ PUBLIC_URL: "https://padi.example.com", ...extra });
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("PADI_API_MODE", () => {
  it("is checked and lowercased at startup", () => {
    expect(webOptionsFromEnv(env({ PADI_API_MODE: "Direct" }), {}, () => {}).operator.PADI_API_MODE).toBe("direct");
    expect(webOptionsFromEnv(env({ PADI_API_MODE: " auto " }), {}, () => {}).operator.PADI_API_MODE).toBe("auto");
    expect(() => webOptionsFromEnv(env({ PADI_API_MODE: "foo" }), {}, () => {})).toThrow(/PADI_API_MODE must be one of proxy, direct, auto/);
  });

  it("is left out when it is empty, as the Compose files pass it when .env does not set it", () => {
    expect(operatorOverrides({ PADI_API_MODE: "" })).not.toHaveProperty("PADI_API_MODE");
    expect(operatorOverrides({})).not.toHaveProperty("PADI_API_MODE");
  });
});

describe("the administrator from ADMIN_EMAIL and ADMIN_PASSWORD", () => {
  it("is not created with the password an earlier example file had", async () => {
    const opts = { publicUrl: new URL("http://127.0.0.1:1"), host: "127.0.0.1", port: 0, dataDir: ":memory:", operator: {}, log: () => {} };
    await expect(createWebApp({ ...opts, adminEmail: "admin@example.com", adminPassword: "change-me-to-a-long-password" })).rejects.toThrow(/example value/);
    const web = await createWebApp({ ...opts, adminEmail: "admin@example.com", adminPassword: "a long password of my own" });
    try {
      expect(web.ctx.store.getUserByEmail("admin@example.com")?.isAdmin).toBe(true);
    } finally {
      await web.close();
    }
  });
});

describe("/healthz", () => {
  it("reports the commit and the CI run of the image (REVISION, BUILD) when it has them", async () => {
    const fromEnv = webOptionsFromEnv(env({ REVISION: " 0123456789abcdef0123456789abcdef01234567 ", BUILD: " 123.2 " }), {}, () => {});
    expect([fromEnv.revision, fromEnv.build]).toEqual(["0123456789abcdef0123456789abcdef01234567", "123.2"]);
    // The Dockerfile sets both to an empty value when the build passes none.
    const empty = webOptionsFromEnv(env({ REVISION: "", BUILD: "" }), {}, () => {});
    expect([empty.revision, empty.build]).toEqual([undefined, undefined]);
    const opts = { publicUrl: new URL("http://127.0.0.1:1"), host: "127.0.0.1", port: 0, dataDir: ":memory:", operator: {}, log: () => {} };
    for (const revision of [undefined, "0123456789abcdef0123456789abcdef01234567"]) {
      const web = await createWebApp({ ...opts, ...(revision ? { revision, build: "123.2" } : {}) });
      const server = web.app.listen(0, "127.0.0.1");
      try {
        await new Promise<void>((resolve) => server.once("listening", resolve));
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`);
        expect(await res.json()).toEqual(revision ? { status: "ok", version: VERSION, revision, build: "123.2" } : { status: "ok", version: VERSION });
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await web.close();
      }
    }
  });
});

describe("deploy files", () => {
  it("put deploy/server and the commit into the image, for pull deploys", () => {
    const ignore = read(".dockerignore").split("\n");
    expect(ignore).not.toContain("deploy");
    expect(ignore).toContain("deploy/*");
    expect(ignore).toContain("!deploy/server");
    const dockerfile = read("Dockerfile");
    const final = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    expect(final).toContain("COPY deploy/server ./deploy/server");
    expect(final).toMatch(/^ARG REVISION=""$/m);
    expect(final).toMatch(/^ARG BUILD=""$/m);
    expect(final).toMatch(/^ENV REVISION=\$REVISION \\\n {4}BUILD=\$BUILD$/m);
    // Every build in CI passes the commit and the run, so the published image is the one tested.
    const ci = read(".github/workflows/ci.yml");
    expect(ci.match(/build-args: \|\n {12}REVISION=\$\{\{ github\.sha \}\}\n {12}BUILD=\$\{\{ github\.run_id \}\}\.\$\{\{ github\.run_attempt \}\}\n/g)).toHaveLength(3);
    expect(ci).toContain('echo "build=$GITHUB_RUN_ID.$GITHUB_RUN_ATTEMPT" >>"$GITHUB_OUTPUT"');
  });

  it("install in pull mode the files the SSH deploy copies", () => {
    const copied = read(".github/scripts/ssh-deploy.sh").match(/tar -C deploy\/server -cf - (.+) \|/)?.[1].split(" ");
    const installed = read("deploy/server/pull-deploy.sh").match(/^FILES=\((.+)\)$/m)?.[1].split(" ");
    expect(copied).toBeDefined();
    expect(installed?.sort()).toEqual(copied?.sort());
    expect(copied).toContain("pull-deploy.sh");
  });

  it("keep SSH deploys unless DEPLOY_MODE is pull, and roll back only over SSH", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci.match(/DEPLOY_MODE: \$\{\{ vars\.DEPLOY_MODE \|\| 'ssh' \}\}/g)).toHaveLength(2);
    expect(ci).toContain(`run: .github/scripts/ssh-deploy.sh wait-revision "https://$DOMAIN" "$GITHUB_SHA" "$BUILD"`);
    expect(ci).toContain("BUILD: ${{ needs.image.outputs.build }}");
    expect(ci).toContain("DOMAIN: ${{ vars.PADI_DOMAIN || 'padi.mcp.visin.ch' }}");
    expect(ci).toContain("run: ./pull-deploy.sh rollback");
  });

  it("pass PADI_API_MODE to the service (auto by default) and name the Compose project", () => {
    for (const path of ["deploy/docker-compose.yml", "deploy/server/compose.yml"]) {
      const compose = read(path);
      // auto by default: the proxy, and the direct address if the proxy stops working.
      expect(compose, path).toContain("PADI_API_MODE: ${PADI_API_MODE:-auto}");
      expect(compose, path).toMatch(/^name: padi-mcp$/m);
    }
  });

  it("publish no port of the service on the server: the proxy reaches it over a Docker network", () => {
    const compose = read("deploy/server/compose.yml");
    const service = compose.slice(compose.indexOf("\n  padi-mcp:"), compose.indexOf("\n  caddy:"));
    expect(service).toContain("image: ${PADI_MCP_IMAGE");
    expect(service).not.toMatch(/^\s+ports:/m);
    // Only the answer "host" in setup-server.sh publishes one, in compose.override.yml.
    const setup = read("deploy/server/setup-server.sh");
    expect(setup).toContain('"${BIND_ADDRESS:-127.0.0.1}:${HOST_PORT:-3000}:3000"');
    expect(setup).toContain("traefik.http.routers.padi-mcp.rule=Host(");
    expect(read("deploy/server/.env.example")).not.toMatch(/^HOST_PORT=/m);
  });

  it("say that SMTP_URL is also used for the welcome e-mail to approved people", () => {
    for (const path of ["deploy/docker-compose.yml", "deploy/server/compose.yml", "deploy/.env.example", "deploy/server/.env.example"]) {
      const text = read(path);
      // The comment lines right before SMTP_URL.
      const lines = text.slice(0, text.search(/^\s*#?SMTP_URL[:=]/m)).trimEnd().split("\n");
      const comment = lines.slice(lines.findLastIndex((line) => !/^\s*#/.test(line)) + 1).join(" ");
      expect(comment, path).toContain("access requests");
      expect(comment, path).toContain("welcome e-mail");
    }
  });

  it("ship no administrator password", () => {
    for (const path of ["deploy/.env.example", "deploy/server/.env.example"]) {
      const text = read(path);
      expect(text, path).toMatch(/^ADMIN_EMAIL=$/m);
      expect(text, path).toMatch(/^ADMIN_PASSWORD=$/m);
      expect(text, path).not.toContain("change-me");
    }
  });
});
