// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fabrintek Engenharia Digital Ltda

// What the API reports names a server by its id and nothing else: no address,
// operator, handle, region or date it joined, in a status or in a history, and
// the probe says only what the tool is called.

import { expect, test } from "bun:test";
import { Monitor } from "../src/monitor";
import { PROBE_USER_AGENT, probe } from "../src/probe";
import { parseServers } from "../src/registry";
import { Store } from "../src/store";
import { realBindingSql } from "./sql";

const servers = parseServers({
  servers: [{
    id: "quiet-lantern", kind: "node", url: "https://origin-host.example.net", operator: "Acme Hosting",
    github: "acme-ops", contact: "ops@acme.example", region: "BR", behind_cdn: true, added: "2026-05-07",
  }],
});

const SECRETS = ["origin-host", "example.net", "Acme", "acme", "BR", "2026-05-07", "behind_cdn", "region", "operator", "github", "contact", "https://", "added", "nickname"];

async function run(fail: boolean) {
  let now = Date.UTC(2026, 11, 1, 12);
  const m = new Monitor(new Store(realBindingSql()), "test", {
    now: () => now,
    fetch: async () => {
      if (fail) throw new TypeError("fetch failed: origin-host.example.net unreachable");
      return new Response("ok");
    },
  });
  for (let i = 0; i < 4; i++) {
    await m.round(servers);
    now += 30_000;
  }
  return m;
}

for (const fail of [false, true]) {
  test(`the snapshot and the history carry the id and the figures only (probe ${fail ? "failing" : "up"})`, async () => {
    const m = await run(fail);
    const body = JSON.stringify(m.status(servers)) + JSON.stringify({ id: "quiet-lantern", days: m.historyStatus("quiet-lantern", 90) });
    for (const secret of SECRETS) expect(body).not.toContain(secret);
    expect(body).toContain("quiet-lantern");
  });
}

test("a failed probe reports the layer only, never the error's text", async () => {
  const m = await run(true);
  const s = m.status(servers).servers[0]!;
  expect(["timeout", "status", "other"]).toContain(s.last_error!);
});

test("the probe's User-Agent names the tool and nothing else", async () => {
  const seen: Headers[] = [];
  await probe("https://origin-host.example.net", {
    now: Date.now,
    fetch: async (_u, init) => {
      seen.push(new Headers(init.headers));
      return new Response("ok");
    },
  });
  expect(seen[0]!.get("User-Agent")).toBe(PROBE_USER_AGENT);
  expect(PROBE_USER_AGENT).not.toMatch(/[./:]/);
});
