// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fabrintek Engenharia Digital Ltda

// The two places the list of servers can be read from, and what the monitor
// does when the one it is configured with does not answer.

import { describe, expect, test } from "bun:test";
import { REGISTRY_FOR_MS, Registry, loadRegistry, type CachedRegistry } from "../src/source";

const doc = (id: string) => ({
  servers: [{ id, kind: "node", url: `https://${id}.example.org`, operator: "T", github: "t", behind_cdn: false, added: "2026-10-01" }],
});
const respond = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
const never = async (): Promise<Response> => {
  throw new Error("the address source must not be used");
};

describe("loadRegistry", () => {
  test("reads the private source", async () => {
    const s = await loadRegistry({ REGISTRY_JSON: JSON.stringify(doc("a")) }, never);
    expect(s.map((x) => x.id)).toEqual(["a"]);
  });

  test("reads the address source when there is no private one", async () => {
    const s = await loadRegistry({ REGISTRY_URL: "https://source.example.org/list.json" }, respond(doc("b")));
    expect(s.map((x) => x.id)).toEqual(["b"]);
  });

  test("the private source wins when both are set", async () => {
    const s = await loadRegistry({ REGISTRY_JSON: JSON.stringify(doc("a")), REGISTRY_URL: "https://source.example.org/x" }, never);
    expect(s[0]!.id).toBe("a");
  });

  test("checks both with the same rules", async () => {
    const bad = { servers: [{ ...doc("a").servers[0], url: "http://a.example.org" }] };
    await expect(loadRegistry({ REGISTRY_JSON: JSON.stringify(bad) }, never)).rejects.toThrow("https");
    await expect(loadRegistry({ REGISTRY_URL: "https://source.example.org/x" }, respond(bad))).rejects.toThrow("https");
  });

  test("errors never carry an address or a body", async () => {
    const url = "https://source.example.org/secret-path.json";
    const err = async (env: object, f = never) => loadRegistry(env, f).catch((e: Error) => e.message);
    expect(await err({ REGISTRY_URL: url }, respond("secret body", 404))).not.toMatch(/example|secret/);
    expect(await err({ REGISTRY_JSON: "{secret" })).not.toContain("secret");
    expect(await err({})).toBe("no registry source is configured");
  });
});

function keeper(env: object, fetcher: typeof never, init?: CachedRegistry) {
  let stored = init;
  let now = 1_000_000;
  const logs: string[] = [];
  const r = new Registry(env, { read: async () => stored, write: async (c) => void (stored = c) }, fetcher, () => now, (m) => logs.push(m));
  return { r, logs, advance: (ms: number) => void (now += ms), stored: () => stored };
}

describe("Registry", () => {
  test("a failing source with nothing kept is unknown, and the log does not name it", async () => {
    const k = keeper({ REGISTRY_JSON: "{broken" }, never);
    expect(await k.r.servers()).toBeNull();
    expect(k.logs).toHaveLength(1);
    expect(k.logs[0]).not.toContain("broken");
  });

  test("a failing address source with nothing kept is unknown", async () => {
    const k = keeper({ REGISTRY_URL: "https://source.example.org/x" }, respond({}, 500));
    expect(await k.r.servers()).toBeNull();
    expect(k.logs.join()).not.toContain("source.example.org");
  });

  test("keeps the last good list when the source fails later", async () => {
    let ok = true;
    const k = keeper({ REGISTRY_URL: "https://source.example.org/x" }, async () => (ok ? new Response(JSON.stringify(doc("a"))) : new Response("", { status: 503 })));
    expect((await k.r.servers())!.map((s) => s.id)).toEqual(["a"]);
    ok = false;
    k.advance(REGISTRY_FOR_MS + 1);
    expect((await k.r.servers())!.map((s) => s.id)).toEqual(["a"]);
  });

  test("a list kept in storage serves after a restart", async () => {
    const first = keeper({ REGISTRY_JSON: JSON.stringify(doc("a")) }, never);
    await first.r.servers();
    const second = keeper({ REGISTRY_JSON: "{broken" }, never, first.stored());
    expect((await second.r.servers())!.map((s) => s.id)).toEqual(["a"]);
  });

  test("moves from the address source to the private one", async () => {
    const k = keeper({ REGISTRY_JSON: JSON.stringify(doc("b")), REGISTRY_URL: "https://source.example.org/x" }, never, { fetchedAt: 0, servers: [] });
    expect((await k.r.servers())!.map((s) => s.id)).toEqual(["b"]);
  });
});
