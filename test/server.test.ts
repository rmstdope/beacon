import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubError } from "../src/github.js";
import { FakeFiler } from "./fake-filer.js";
import { FixedWindowLimiter } from "../src/rate-limit.js";
import { createApp, type AppOptions } from "../src/server.js";
import { loadConfig, type Client } from "../src/config.js";
import { bytes, png, pngChunk, tinyJpeg, tinyWebp } from "./images.js";

const RQ = "https://retroquest.rmstdope.eu";
const NESER = "https://neser.rmstdope.eu";

const clients = new Map<string, Client>([
  ["retroquest", { repo: { owner: "rmstdope", name: "retroquest" }, origins: [RQ] }],
  ["neser", { repo: { owner: "rmstdope", name: "neser" }, origins: [NESER] }],
]);

const report = {
  clientId: "retroquest",
  type: "bug",
  title: "Score resets",
  description: "SECRET-DESCRIPTION-TEXT",
};

function setup(overrides: Partial<AppOptions> = {}) {
  const filer = new FakeFiler();
  const logs: string[] = [];
  const now = () => 0;
  const app = createApp({
    clients,
    filer,
    ipLimiter: new FixedWindowLimiter({ limit: 5, windowMs: 600_000, now }),
    clientLimiter: new FixedWindowLimiter({ limit: 50, windowMs: 3_600_000, now }),
    revision: "0123456789abcdef0123456789abcdef01234567",
    log: (entry) => logs.push(JSON.stringify(entry)),
    ...overrides,
  });
  return { app, filer, logs };
}

function post(app: ReturnType<typeof setup>["app"], body: unknown, headers: Record<string, string> = {}) {
  return app.request("/v1/reports", {
    method: "POST",
    headers: { origin: RQ, "content-type": "application/json", "x-forwarded-for": "203.0.113.7", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function errorOf(res: Response) {
  return (await res.json()) as { error: string; message: string };
}

describe("POST /v1/reports", () => {
  it("files the report in the client's repository and returns the issue number", async () => {
    const { app, filer } = setup();
    const res = await post(app, report);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ reference: 101 });
    expect(filer.filed[0]?.repo).toEqual({ owner: "rmstdope", name: "retroquest" });
    expect(filer.filed[0]?.issue.labels).toEqual(["bug", "via-beacon"]);
    expect(filer.filed[0]?.issue.body).toContain("SECRET-DESCRIPTION-TEXT");
  });

  it("echoes the allowed origin for CORS, without credentials", async () => {
    const { app } = setup();
    const res = await post(app, report);
    expect(res.headers.get("access-control-allow-origin")).toBe(RQ);
    expect(res.headers.get("vary")).toContain("Origin");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("uses the browser's User-Agent header when the report has none, capped at 512", async () => {
    const { app, filer } = setup();
    await post(app, report, { "user-agent": `Agent/${"x".repeat(600)}` });
    const body = filer.filed[0]?.issue.body ?? "";
    expect(body).toContain("| Browser | `Agent/");
    expect(body).not.toContain("x".repeat(520));
  });

  it("prefers the report's own userAgent", async () => {
    const { app, filer } = setup();
    await post(app, { ...report, userAgent: "Reported/1" }, { "user-agent": "Header/1" });
    expect(filer.filed[0]?.issue.body).toContain("`Reported/1`");
  });

  it("refuses a request without an Origin header", async () => {
    const { app, filer } = setup();
    const res = await app.request("/v1/reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
    });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).error).toBe("forbidden");
    expect(filer.filed).toHaveLength(0);
  });

  it("checks the origin before the body size", async () => {
    const { app } = setup();
    const res = await post(app, { ...report, description: "x".repeat(20_000) }, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });

  it("falls back to the socket address without X-Forwarded-For", async () => {
    const { app } = setup();
    const env = { incoming: { socket: { remoteAddress: "198.51.100.9" } } };
    const send = () =>
      app.request(
        "/v1/reports",
        { method: "POST", headers: { origin: RQ, "content-type": "application/json" }, body: JSON.stringify(report) },
        env,
      );
    for (let i = 0; i < 5; i++) expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(429);
    expect((await post(app, report, { "x-forwarded-for": "198.51.100.10" })).status).toBe(201);
  });

  it("limits a whole IPv6 /64 together", async () => {
    const { app } = setup();
    for (let i = 0; i < 5; i++) {
      expect((await post(app, report, { "x-forwarded-for": `2001:db8:1:2::${String(i + 1)}` })).status).toBe(201);
    }
    expect((await post(app, report, { "x-forwarded-for": "2001:db8:1:2:ffff::9" })).status).toBe(429);
    expect((await post(app, report, { "x-forwarded-for": "2001:db8:1:3::1" })).status).toBe(201);
  });

  it("does not spend an IP's allowance when the client limit refuses", async () => {
    const now = () => 0;
    const { app } = setup({ clientLimiter: new FixedWindowLimiter({ limit: 1, windowMs: 60_000, now }) });
    expect((await post(app, report, { "x-forwarded-for": "203.0.113.1" })).status).toBe(201);
    for (let i = 0; i < 6; i++) {
      expect((await post(app, report, { "x-forwarded-for": "203.0.113.2" })).status).toBe(429);
    }
    const neser = { ...report, clientId: "neser" };
    const fromNeser = { "x-forwarded-for": "203.0.113.2", origin: NESER };
    expect((await post(app, neser, fromNeser)).status).toBe(201);
  });

  it("refuses an origin no client allows, without CORS headers", async () => {
    const { app } = setup();
    const res = await post(app, report, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("refuses another client's origin and an unknown client alike", async () => {
    const { app } = setup();
    const wrongOrigin = await post(app, report, { origin: NESER });
    const unknownClient = await post(app, { ...report, clientId: "nope" });
    expect(wrongOrigin.status).toBe(403);
    expect(unknownClient.status).toBe(403);
    expect(await errorOf(wrongOrigin)).toEqual(await errorOf(unknownClient));
  });

  describe("from a desktop app", () => {
    const DESKTOP = "app://retroquest";
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    // Loaded through the real configuration, so the origin has to pass its validation too.
    const desktopClients = () =>
      loadConfig({
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(pem).toString("base64"),
        BEACON_CLIENTS: JSON.stringify({ retroquest: { repo: "rmstdope/retroquest", origins: [RQ, DESKTOP] } }),
      }).clients;

    it("files a report from a configured desktop origin and echoes it for CORS", async () => {
      const { app, filer } = setup({ clients: desktopClients() });
      const res = await post(app, report, { origin: DESKTOP });
      expect(res.status).toBe(201);
      expect(res.headers.get("access-control-allow-origin")).toBe(DESKTOP);
      expect(filer.filed[0]?.repo).toEqual({ owner: "rmstdope", name: "retroquest" });
    });

    it("refuses a desktop origin no client allows, and the opaque origin null", async () => {
      const { app, filer } = setup({ clients: desktopClients() });
      for (const origin of ["app://other", "null"]) {
        const res = await post(app, report, { origin });
        expect(res.status, origin).toBe(403);
        expect(res.headers.get("access-control-allow-origin"), origin).toBeNull();
      }
      expect(filer.filed).toEqual([]);
    });
  });

  it("refuses a body that is not JSON by content type", async () => {
    const { app } = setup();
    const res = await post(app, JSON.stringify(report), { "content-type": "text/plain" });
    expect(res.status).toBe(415);
    expect((await errorOf(res)).error).toBe("unsupported_media_type");
  });

  it("accepts a JSON content type with a charset", async () => {
    const { app } = setup();
    const res = await post(app, report, { "content-type": "application/json; charset=utf-8" });
    expect(res.status).toBe(201);
  });

  it("refuses a body over 9 MB before parsing it", async () => {
    const { app, filer } = setup();
    const res = await post(app, { ...report, padding: "x".repeat(9 * 1024 * 1024) });
    expect(res.status).toBe(413);
    expect(await errorOf(res)).toEqual({ error: "too_large", message: "body is over 9 MB" });
    expect(filer.calls).toBe(0);
  });

  it("rejects malformed JSON", async () => {
    const { app } = setup();
    const res = await post(app, "{not json");
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ error: "invalid_report", field: "body" });
  });

  it("names the invalid field", async () => {
    const { app } = setup();
    const res = await post(app, { ...report, type: "question" });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({
      error: "invalid_report",
      field: "type",
      message: expect.stringContaining("type") as unknown,
    });
  });

  it("limits each client IP to 5 reports, read from the rightmost X-Forwarded-For entry", async () => {
    const { app } = setup();
    for (let i = 0; i < 5; i++) {
      expect((await post(app, report, { "x-forwarded-for": `10.0.0.${String(i)}, 203.0.113.7` })).status).toBe(201);
    }
    const res = await post(app, report, { "x-forwarded-for": "10.9.9.9, 203.0.113.7" });
    expect(res.status).toBe(429);
    expect((await errorOf(res)).error).toBe("rate_limited");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    // Retry-After is not CORS-safelisted: without this a browser hides it from the frontend.
    expect(res.headers.get("access-control-expose-headers")).toContain("Retry-After");
    expect((await post(app, report, { "x-forwarded-for": "203.0.113.8" })).status).toBe(201);
  });

  it("limits each client ID", async () => {
    const now = () => 0;
    const { app } = setup({ clientLimiter: new FixedWindowLimiter({ limit: 1, windowMs: 60_000, now }) });
    expect((await post(app, report, { "x-forwarded-for": "203.0.113.1" })).status).toBe(201);
    expect((await post(app, report, { "x-forwarded-for": "203.0.113.2" })).status).toBe(429);
  });

  it("does not count rejected requests against the rate limit", async () => {
    const { app } = setup();
    for (let i = 0; i < 10; i++) await post(app, { ...report, type: "question" });
    expect((await post(app, report)).status).toBe(201);
  });

  it("answers 502 when GitHub fails, without retrying", async () => {
    const { app, filer } = setup();
    filer.failWith = new GitHubError("GitHub answered 503");
    const res = await post(app, report);
    expect(res.status).toBe(502);
    expect((await errorOf(res)).error).toBe("upstream_failed");
  });

  it("answers 500 for an unexpected failure", async () => {
    const { app, filer } = setup();
    filer.failWith = new Error("bug");
    const res = await post(app, report);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).error).toBe("internal");
  });

  it("never logs report text or client IPs", async () => {
    const { app, logs, filer } = setup();
    await post(app, report);
    filer.failWith = new GitHubError("GitHub answered 503");
    await post(app, report);
    for (let i = 0; i < 6; i++) await post(app, report);
    await post(app, { ...report, "SECRET-KEY-NAME": 1 });
    const all = logs.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toContain("SECRET-DESCRIPTION-TEXT");
    expect(all).not.toContain("Score resets");
    expect(all).not.toContain("203.0.113.7");
    expect(all).not.toContain("SECRET-KEY-NAME");
  });
});

const shot = (image: Uint8Array) => ({ data: Buffer.from(image).toString("base64") });
const MiB = 1024 * 1024;
const NOV_22 = Date.parse("2026-11-22T23:59:59Z");

/** A PNG of exactly `size` bytes, padded with a private chunk that cleaning drops. */
function bigPng(size: number): Uint8Array {
  return png(pngChunk("prVt", new Uint8Array(size - png().length - 12)));
}

describe("POST /v1/reports with screenshots", () => {
  it("hands the cleaned screenshots to the filer in a dated folder, and shows them in the issue", async () => {
    const { app, filer, logs } = setup({ now: () => NOV_22, randomHex: () => "7f3a9c" });
    const withText = png(pngChunk("tEXt", "GPS\0home"));
    const res = await post(app, { ...report, screenshots: [shot(withText), shot(tinyJpeg()), shot(tinyWebp())] });
    expect(res.status).toBe(201);
    const filed = filer.filed[0];
    expect(filed?.files).toEqual([
      { path: "2026-11-22-7f3a9c/1.png", bytes: png() },
      { path: "2026-11-22-7f3a9c/2.jpg", bytes: tinyJpeg() },
      { path: "2026-11-22-7f3a9c/3.webp", bytes: tinyWebp() },
    ]);
    expect(filed?.issue.body).toContain(
      "![Screenshot 2 of 3 from the user](https://github.com/stored/2026-11-22-7f3a9c/2.jpg?raw=true)",
    );
    expect(logs.some((line) => line.includes('"event":"report.filed"') && line.includes('"screenshots":3'))).toBe(true);
  });

  it("uses a fresh six-hex-digit folder code by default", async () => {
    const { app, filer } = setup();
    await post(app, { ...report, screenshots: [shot(png())] });
    await post(app, { ...report, screenshots: [shot(png())] });
    const paths = filer.filed.map((f) => f.files[0]?.path ?? "");
    for (const path of paths) expect(path).toMatch(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{6}\/1\.png$/);
    expect(paths[0]).not.toBe(paths[1]);
  });

  it("files a report without screenshots exactly as before, with nothing to store", async () => {
    const { app, filer } = setup();
    expect((await post(app, report)).status).toBe(201);
    expect(filer.filed[0]?.files).toEqual([]);
    expect(filer.filed[0]?.issue.body).not.toContain("### Screenshot");
  });

  it("accepts three 2 MB screenshots in one request", async () => {
    const { app, filer } = setup();
    const big = shot(bigPng(2 * MiB));
    const res = await post(app, { ...report, screenshots: [big, big, big] });
    expect(res.status).toBe(201);
    expect(filer.filed[0]?.files).toHaveLength(3);
  });

  it("refuses bad screenshots with the documented status and message, filing and storing nothing", async () => {
    const cases: [unknown[], number, string, string][] = [
      [[shot(png()), shot(png()), shot(png()), shot(png())], 400, "invalid_report", "screenshots: at most 3"],
      [[shot(png()), { data: "%%%" }], 400, "invalid_report", "screenshots[2]: not base64"],
      [[shot(bigPng(2 * MiB + 1))], 413, "too_large", "screenshots[1]: over 2 MB"],
      [[shot(png()), shot(png()), shot(bytes("GIF89a"))], 415, "unsupported_media_type", "screenshots[3]: not a PNG, JPEG or WebP image"],
    ];
    for (const [screenshots, status, error, message] of cases) {
      const { app, filer, logs } = setup();
      const res = await post(app, { ...report, screenshots });
      expect(res.status, message).toBe(status);
      expect(await errorOf(res), message).toEqual({ error, message, field: "screenshots" });
      expect(filer.calls, message).toBe(0);
      expect(logs.join("\n"), message).toContain('"field":"screenshots"');
    }
  });

  it("checks the client, the origin and the limits before storing anything", async () => {
    const { app, filer } = setup();
    const withShot = { ...report, screenshots: [shot(png())] };
    expect((await post(app, { ...withShot, clientId: "nope" })).status).toBe(403);
    expect((await post(app, withShot, { origin: NESER })).status).toBe(403);
    expect((await post(app, withShot, { "content-type": "text/plain" })).status).toBe(415);
    expect(filer.calls).toBe(0);
    for (let i = 0; i < 5; i++) expect((await post(app, withShot)).status).toBe(201);
    expect((await post(app, withShot)).status).toBe(429);
    expect(filer.calls).toBe(5);
  });

  it("answers 502 and files nothing when storing fails", async () => {
    const { app, filer } = setup();
    filer.failWith = new GitHubError("storing a screenshot answered 500");
    const res = await post(app, { ...report, screenshots: [shot(png())] });
    expect(res.status).toBe(502);
    expect((await errorOf(res)).error).toBe("upstream_failed");
    expect(filer.filed).toHaveLength(0);
  });
});

describe("POST /v1/reports with a save game", () => {
  const SAVE_TEXT = '{ "v": 1, "root": "SECRET-SAVE-TEXT K\u00e5re" }\n';
  const save = (text: string | Uint8Array = SAVE_TEXT) => ({ data: Buffer.from(text).toString("base64") });

  it("stores the save as save.json beside the screenshots, byte for byte, and links it in the issue", async () => {
    const { app, filer, logs } = setup({ now: () => NOV_22, randomHex: () => "7f3a9c" });
    const res = await post(app, { ...report, screenshots: [shot(png())], save: save() });
    expect(res.status).toBe(201);
    const filed = filer.filed[0];
    expect(filed?.files).toEqual([
      { path: "2026-11-22-7f3a9c/1.png", bytes: png() },
      { path: "2026-11-22-7f3a9c/save.json", bytes: new Uint8Array(Buffer.from(SAVE_TEXT)) },
    ]);
    expect(filed?.issue.body).toContain("![Screenshot from the user](https://github.com/stored/2026-11-22-7f3a9c/1.png?raw=true)");
    expect(filed?.issue.body).toContain("### Save game\n\n[save.json](https://github.com/stored/2026-11-22-7f3a9c/save.json) (1 KB),");
    expect(filed?.issue.body).not.toContain("SECRET-SAVE-TEXT");
    const line = logs.find((entry) => entry.includes('"event":"report.filed"')) ?? "";
    expect(JSON.parse(line)).toMatchObject({ screenshots: 1, save: true });
    expect(logs.join("\n")).not.toContain("SECRET-SAVE-TEXT");
  });

  it("stores a save sent without screenshots", async () => {
    const { app, filer } = setup({ now: () => NOV_22, randomHex: () => "7f3a9c" });
    expect((await post(app, { ...report, save: save() })).status).toBe(201);
    expect(filer.filed[0]?.files.map((f) => f.path)).toEqual(["2026-11-22-7f3a9c/save.json"]);
    expect(filer.filed[0]?.issue.body).not.toContain("### Screenshot");
    expect(filer.filed[0]?.issue.body).toContain("### Save game");
  });

  it("logs save false and links no save when none is sent", async () => {
    const { app, filer, logs } = setup();
    await post(app, report);
    expect(filer.filed[0]?.issue.body).not.toContain("Save game");
    expect(JSON.parse(logs.find((entry) => entry.includes("report.filed")) ?? "{}")).toMatchObject({ save: false });
  });

  it("accepts the largest valid report: three 2 MB screenshots, a 512 KB save and the longest text", async () => {
    const { app, filer } = setup();
    const big = shot(bigPng(2 * MiB));
    const largest = {
      ...report,
      title: "t".repeat(120),
      description: "d".repeat(5_000),
      pageUrl: "https://retroquest.rmstdope.eu/" + "p".repeat(2_000),
      appVersion: "v".repeat(64),
      userAgent: "u".repeat(512),
      screenshots: [big, big, big],
      save: save(`"${"x".repeat(512 * 1024 - 2)}"`),
    };
    expect(JSON.stringify(largest).length).toBeLessThan(9 * MiB);
    expect((await post(app, largest)).status).toBe(201);
    expect(filer.filed[0]?.files).toHaveLength(4);
  });

  it("refuses a bad save with the documented status and message, filing and storing nothing", async () => {
    const cases: [unknown, number, string, string][] = [
      [{ data: "%%%%" }, 400, "invalid_report", "save: not base64"],
      [save(`"${"x".repeat(512 * 1024 - 1)}"`), 413, "too_large", "save: over 512 KB"],
      [save("not json"), 415, "unsupported_media_type", "save: not JSON"],
    ];
    for (const [bad, status, error, message] of cases) {
      const { app, filer, logs } = setup();
      const res = await post(app, { ...report, screenshots: [shot(png())], save: bad });
      expect(res.status, message).toBe(status);
      expect(await errorOf(res), message).toEqual({ error, message, field: "save" });
      expect(filer.calls, message).toBe(0);
      expect(logs.join("\n"), message).toContain('"field":"save"');
    }
  });

  it("checks the client and origin before storing a save", async () => {
    const { app, filer } = setup();
    expect((await post(app, { ...report, clientId: "nope", save: save() })).status).toBe(403);
    expect((await post(app, { ...report, save: save() }, { origin: NESER })).status).toBe(403);
    expect(filer.calls).toBe(0);
  });
});

describe("POST /v1/reports, large bodies in flight", () => {
  const sized = (body: unknown) => {
    const text = JSON.stringify(body);
    return { text, headers: { "content-length": String(Buffer.byteLength(text)) } };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  /** Holds the filer's calls until `release` is called. */
  function hold(filer: ReturnType<typeof setup>["filer"]) {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    filer.hold = promise.then(() => undefined);
    return () => {
      resolve(undefined);
    };
  }
  const statuses = (pending: (Response | Promise<Response>)[]) => Promise.all(pending.map(async (p) => (await p).status));

  it("reads at most the configured number of large bodies at once; the rest wait, then succeed", async () => {
    const { app, filer } = setup({ maxLargeInFlight: 2 });
    const release = hold(filer);
    const large = sized({ ...report, screenshots: [shot(bigPng(100_000))] });
    const pending = [1, 2, 3, 4].map((i) => post(app, large.text, { ...large.headers, "x-forwarded-for": `203.0.113.${String(i)}` }));
    await tick();
    expect(filer.inFlight).toBe(2);
    expect(filer.calls).toBe(2);

    filer.hold = undefined; // the two in flight stay held; new calls are not
    const small = sized(report);
    const quick = await post(app, small.text, { ...small.headers, "x-forwarded-for": "198.51.100.1" });
    expect(quick.status).toBe(201);
    filer.maxInFlight = filer.inFlight; // count only the large reports from here on

    release();
    expect(await statuses(pending)).toEqual([201, 201, 201, 201]);
    expect(filer.maxInFlight).toBe(2);
  });

  it("gates a body of unknown length, but refuses an oversized declared one without waiting", async () => {
    const { app, filer } = setup({ maxLargeInFlight: 1 });
    const release = hold(filer);
    const first = post(app, { ...report, screenshots: [shot(png())] }); // no content-length: gated
    await tick();
    expect(filer.inFlight).toBe(1);
    const unknown = post(app, report, { "x-forwarded-for": "198.51.100.2" });
    await tick();
    expect(filer.calls).toBe(1); // still waiting for the slot

    const oversized = await post(app, report, { "content-length": String(10 * MiB), "x-forwarded-for": "198.51.100.3" });
    expect(oversized.status).toBe(413);

    filer.hold = undefined;
    release();
    expect((await first).status).toBe(201);
    expect((await unknown).status).toBe(201);
  });

  it("gives one address one large slot at a time, so it cannot take them all", async () => {
    const { app, filer } = setup({ maxLargeInFlight: 2 });
    const release = hold(filer);
    const large = sized({ ...report, screenshots: [shot(bigPng(100_000))] });
    const same = { ...large.headers, "x-forwarded-for": "203.0.113.50" };
    const pending = [post(app, large.text, same), post(app, large.text, same)];
    await tick();
    expect(filer.calls).toBe(1); // a slot is free, but this address already holds one
    pending.push(post(app, large.text, { ...large.headers, "x-forwarded-for": "203.0.113.51" }));
    await tick();
    expect(filer.calls).toBe(2);
    filer.hold = undefined;
    release();
    expect(await statuses(pending)).toEqual([201, 201, 201]);
  });

  it("answers 408 and frees the slot when a large body does not arrive in time", async () => {
    const { app, logs } = setup({ maxLargeInFlight: 1, bodyDeadlineMs: 50 });
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
    });
    const res = await app.request(
      new Request("http://beacon.test/v1/reports", {
        method: "POST",
        headers: { origin: RQ, "content-type": "application/json", "content-length": "100000", "x-forwarded-for": "203.0.113.60" },
        body: stalled,
        duplex: "half",
      }),
    );
    expect(res.status).toBe(408);
    expect(await errorOf(res)).toEqual({ error: "request_timeout", message: "body took too long to arrive" });
    expect(logs.some((line) => line.includes('"status":408'))).toBe(true);
    const ok = sized({ ...report, screenshots: [shot(bigPng(30_000))] });
    expect((await post(app, ok.text, { ...ok.headers, "x-forwarded-for": "203.0.113.61" })).status).toBe(201);
  });

  it("refuses a body of unknown length once it passes 9 MB", async () => {
    const { app } = setup();
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 12) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const res = await app.request(
      new Request("http://beacon.test/v1/reports", {
        method: "POST",
        headers: { origin: RQ, "content-type": "application/json" },
        body: endless,
        duplex: "half",
      }),
    );
    expect(res.status).toBe(413);
    expect(await errorOf(res)).toEqual({ error: "too_large", message: "body is over 9 MB" });
  });

  it("frees the slot when a large report is refused or fails", async () => {
    const { app, filer } = setup({ maxLargeInFlight: 1 });
    const bad = sized({ ...report, screenshots: [{ data: "%%%%" }], padding: "x".repeat(20_000) });
    expect((await post(app, bad.text, bad.headers)).status).toBe(400);
    filer.failWith = new GitHubError("down");
    const large = sized({ ...report, screenshots: [shot(png(pngChunk("prVt", new Uint8Array(20_000))))] });
    expect((await post(app, large.text, large.headers)).status).toBe(502);
    filer.failWith = undefined;
    expect((await post(app, large.text, { ...large.headers, "x-forwarded-for": "198.51.100.4" })).status).toBe(201);
  });
});

describe("OPTIONS /v1/reports", () => {
  it("answers a preflight from any configured origin", async () => {
    const { app } = setup();
    const res = await app.request("/v1/reports", {
      method: "OPTIONS",
      headers: { origin: NESER, "access-control-request-method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(NESER);
    expect(res.headers.get("access-control-allow-methods")).toBe("POST");
    expect(res.headers.get("access-control-allow-headers")).toBe("Content-Type");
    expect(res.headers.get("access-control-max-age")).toBe("600");
  });

  it("refuses a preflight from an unknown origin", async () => {
    const { app } = setup();
    const res = await app.request("/v1/reports", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("GET /healthz and /release.json", () => {
  it("reports health", async () => {
    const res = await setup().app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("serves the release revision, revalidated", async () => {
    const res = await setup().app.request("/release.json");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revision: "0123456789abcdef0123456789abcdef01234567" });
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it("has no release marker when no revision is known", async () => {
    const res = await setup({ revision: undefined }).app.request("/release.json");
    expect(res.status).toBe(404);
  });

  it("answers unknown paths with a JSON 404", async () => {
    const res = await setup().app.request("/nope");
    expect(res.status).toBe(404);
    expect((await errorOf(res)).error).toBe("not_found");
  });
});
