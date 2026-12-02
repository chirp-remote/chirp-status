// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fabrintek Engenharia Digital Ltda

import { describe, expect, test } from "bun:test";
import shipped from "./fixtures/servers.json";
import { MAX_REGISTRY_BYTES, NEW_FOR_MS, addedAt, isNew, listing, parseServers, readRegistry, type Server } from "../src/registry";

const node = (): Record<string, unknown> => ({
  id: "node-sp-01", kind: "node", url: "https://relay.example.org",
  operator: "Example", github: "example-ops", behind_cdn: false, added: "2026-10-01",
});

describe("parseServers", () => {
  test("accepts a good entry", () => {
    const [s] = parseServers({ servers: [node()] });
    expect(addedAt(s!)).toBe(Date.UTC(2026, 9, 1));
    expect(listing(s!)).toBe("active");
  });

  test("accepts Chirp's list as it stands", () => {
    expect(parseServers(shipped).length).toBeGreaterThan(0);
  });

  const spoilt: Record<string, (s: Record<string, unknown>) => void> = {
    "id with capitals": (s) => { s.id = "Node"; },
    "id with double hyphen": (s) => { s.id = "a--b"; },
    "unknown kind": (s) => { s.kind = "mirror"; },
    "kind not measured yet": (s) => { s.kind = "nostr"; },
    http: (s) => { s.url = "http://relay.example.org"; },
    "ip address": (s) => { s.url = "https://203.0.113.7"; },
    "ipv6 address": (s) => { s.url = "https://[2001:db8::1]"; },
    path: (s) => { s.url = "https://example.org/relay"; },
    query: (s) => { s.url = "https://example.org/?x=1"; },
    credentials: (s) => { s.url = "https://u:p@example.org"; },
    localhost: (s) => { s.url = "https://localhost"; },
    "no dot": (s) => { s.url = "https://relay"; },
    ".internal": (s) => { s.url = "https://db.corp.internal"; },
    ".local": (s) => { s.url = "https://printer.local"; },
    "numeric last label": (s) => { s.url = "https://127.1"; },
    "explicit port": (s) => { s.url = "https://example.org:6379"; },
    "explicit port, alternative HTTPS": (s) => { s.url = "https://example.org:8443/"; },
    "wildcard DNS to loopback": (s) => { s.url = "https://127.0.0.1.nip.io"; },
    "wildcard DNS, sslip": (s) => { s.url = "https://10-0-0-5.sslip.io"; },
    "wildcard DNS, bare service": (s) => { s.url = "https://localtest.me"; },
    "no operator": (s) => { s.operator = ""; },
    "no github": (s) => { delete s.github; },
    "bad github": (s) => { s.github = "-ops"; },
    "bad region": (s) => { s.region = "bra"; },
    "bad date": (s) => { s.added = "15/10/2026"; },
    "bad state": (s) => { s.state = "paused"; },
    "misspelt field": (s) => { s.behind_cnd = true; },
  };
  test("refuses a list past the limit", () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ ...node(), id: `n${i}` }));
    expect(() => parseServers({ servers: many })).toThrow();
  });

  for (const [name, spoil] of Object.entries(spoilt)) {
    test(`refuses: ${name}`, () => {
      const s = node();
      spoil(s);
      expect(() => parseServers({ servers: [s] })).toThrow();
    });
  }

  test("refuses a duplicate id, and names it", () => {
    expect(() => parseServers({ servers: [node(), node()] })).toThrow(/twice/);
  });

  test("refuses anything but a list", () => {
    for (const doc of [null, [], {}, { servers: {} }, "x"]) expect(() => parseServers(doc)).toThrow();
  });
});

test("new for NEW_FOR_MS after it was added", () => {
  const s = parseServers({ servers: [node()] })[0] as Server;
  expect(isNew(s, addedAt(s) + NEW_FOR_MS - 1000)).toBe(true);
  expect(isNew(s, addedAt(s) + NEW_FOR_MS)).toBe(false);
});

describe("readRegistry", () => {
  const body = (text: string, headers: Record<string, string> = {}) => new Response(text, { headers });

  test("reads a list within the limit", async () => {
    expect(await readRegistry(body('{"servers":[]}'))).toEqual({ servers: [] });
  });

  test("refuses a declared size past the limit without reading it", async () => {
    await expect(readRegistry(body("{}", { "Content-Length": String(MAX_REGISTRY_BYTES + 1) }))).rejects.toThrow(/larger/);
  });

  test("refuses a streamed body past the limit, whatever it declares", async () => {
    const chunk = new Uint8Array(1024).fill(32);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += chunk.length;
        c.enqueue(chunk);
      },
    });
    await expect(readRegistry(new Response(stream), 4096)).rejects.toThrow(/larger/);
    // It stopped reading soon after the limit rather than draining the stream.
    expect(sent).toBeLessThan(4096 + 8 * 1024);
  });

  test("refuses something that is not JSON", async () => {
    await expect(readRegistry(body("<html>"))).rejects.toThrow();
  });
});
