// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fabrintek Engenharia Digital Ltda

// Where the monitor runs: one Durable Object, which probes on an alarm every
// 30 s and keeps its record in its own SQLite storage, and the Worker in front
// of it, which serves the API. There is one monitor, so one object: it is the
// single place the figures are made, and it stays where it was created, which
// keeps its vantage point the same from one round to the next.

import { DurableObject } from "cloudflare:workers";
import { MAX_HISTORY_DAYS, Monitor, type DayStatus, type Snapshot } from "./monitor";
import { servePage, upstreamPath } from "./page";
import { alarmNeedsSetting } from "./schedule";
import { Registry, type SourceEnv } from "./source";
import { Store, type Sql } from "./store";
import { INTERVAL_MS } from "./uptime";

export interface Env extends SourceEnv {
  STATUS: DurableObjectNamespace<StatusMonitor>;
  /** Where the probes come from, as the page shows it. */
  VANTAGE: string;
  /** The one origin whose pages may read the API. */
  ALLOW_ORIGIN: string;
  /** The site the status page is published on, served from here at /. */
  SITE_ORIGIN: string;
}

/** How long the edge keeps an answer from the monitor. A page polls every
 * 30 s; caching responses at the edge minimizes direct requests to the
 * Durable Object. */
const EDGE_CACHE_S = 15;

export class StatusMonitor extends DurableObject<Env> {
  private readonly monitor: Monitor;
  private readonly registry: Registry;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql: Sql = {
      exec: <T,>(query: string, ...bindings: unknown[]) => ctx.storage.sql.exec(query, ...bindings).toArray() as T[],
      transaction: (fn) => ctx.storage.transactionSync(fn),
    };
    this.registry = new Registry(
      env,
      { read: () => ctx.storage.get("registry"), write: (c) => ctx.storage.put("registry", c) },
      (url, init) => fetch(url, init),
      Date.now,
    );
    this.monitor = new Monitor(new Store(sql), env.VANTAGE || "Cloudflare", { fetch: (url, init) => fetch(url, init), now: Date.now });
  }

  /** Starts the rounds if they are not running. Called on every request and
   * by the cron, so an alarm that was ever lost is set again. */
  async ensureRunning(): Promise<void> {
    const now = Date.now();
    if (alarmNeedsSetting(await this.ctx.storage.getAlarm(), now)) {
      await this.ctx.storage.setAlarm(now);
    }
  }

  override async alarm(): Promise<void> {
    // The next round is set first: a round that throws still has a successor.
    // If even that fails (e.g. storage error or quota limit), it
    // is logged; the cron sets the alarm again once storage answers.
    try {
      await this.ctx.storage.setAlarm(Date.now() + INTERVAL_MS);
    } catch (e) {
      console.error(`chirp-status: setting the next round: ${(e as Error)?.stack ?? String(e)}`);
    }
    try {
      const servers = await this.registry.servers();
      if (servers) await this.monitor.round(servers);
    } catch (e) {
      // Logged, not rethrown: a rethrown error makes the runtime retry the
      // alarm on its own schedule, on top of the next one already set.
      console.error(`chirp-status: round: ${(e as Error)?.stack ?? String(e)}`);
    }
  }

  /** Every server's status, or null when the list of servers has never
   * loaded: the monitor does not know. */
  async snapshot(): Promise<Snapshot | null> {
    const servers = await this.registry.servers();
    return servers ? this.monitor.status(servers) : null;
  }

  /** One server's history, "unknown" when the list has never loaded, or null
   * for a server the list does not have. */
  async history(id: string, days: number): Promise<DayStatus[] | null | "unknown"> {
    const servers = await this.registry.servers();
    if (!servers) return "unknown";
    if (!servers.some((s) => s.id === id)) return null;
    return this.monitor.historyStatus(id, days);
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const headers = new Headers({
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      // The page reads the monitor's clock from Date, so the ages it shows
      // do not depend on the visitor's clock being right.
      Date: new Date().toUTCString(),
    });
    if (env.ALLOW_ORIGIN) {
      headers.set("Access-Control-Allow-Origin", env.ALLOW_ORIGIN);
      headers.set("Access-Control-Expose-Headers", "Date");
      headers.set("Vary", "Origin");
    }
    const text = (body: string, status: number) => {
      headers.set("Content-Type", "text/plain; charset=utf-8");
      return new Response(body + "\n", { status, headers });
    };

    if (request.method !== "GET" && request.method !== "HEAD") return text("method not allowed", 405);
    if (url.pathname === "/healthz") return text("ok", 200);

    // The page used to be at usechirp.app/status/; here it is at /.
    if (url.pathname === "/status" || url.pathname === "/status/") {
      return Response.redirect(new URL("/" + url.search, url).toString(), 301);
    }
    const page = upstreamPath(url.pathname);
    if (page !== null) {
      try {
        return await servePage(request, env.SITE_ORIGIN || "https://usechirp.app", page, (u, i) => fetch(u, i));
      } catch (e) {
        console.error(`chirp-status: page: ${(e as Error).message}`);
        return text("the status page could not be loaded; the figures are at /v1/servers", 502);
      }
    }

    // Everything below asks the Durable Object. If it fails, say so plainly
    // and log why, rather than letting the runtime answer with a bare 1101:
    // the page reads a 503 as "the monitor is not answering".
    const failed = (what: string, e: unknown) => {
      console.error(`chirp-status: ${what}: ${(e as Error)?.stack ?? String(e)}`);
      return text("the monitor is not answering", 503);
    };
    // The rounds keep themselves going on the object's alarm, and the cron
    // sets it again if it is ever lost: a request does not need to.
    let stub: DurableObjectStub<StatusMonitor>;
    try {
      stub = env.STATUS.getByName("monitor");
    } catch (e) {
      return failed("reaching the monitor", e);
    }

    // An answer is kept at the edge for EDGE_CACHE_S, under a key of only
    // what makes it differ, so a query string cannot get past the cache. The
    // headers, Date first, are always this response's own.
    const cache = (caches as unknown as { default: Cache }).default;
    const edge = async (key: string, make: () => Promise<unknown | null | undefined>, what: string): Promise<Response> => {
      const req = new Request(`${url.origin}${key}`);
      const hit = await cache.match(req);
      if (hit) {
        headers.set("Content-Type", "application/json");
        return new Response(await hit.text(), { status: 200, headers });
      }
      let body: unknown;
      try {
        body = await make();
      } catch (e) {
        return failed(what, e);
      }
      // undefined: the list of servers has never loaded. The answer is that
      // the monitor does not know, never why, and it is not kept at the edge.
      if (body === undefined) return text("the list of servers is not known yet", 503);
      if (body === null) return text("no such server", 404);
      const encoded = JSON.stringify(body);
      ctx.waitUntil(cache.put(req, new Response(encoded, {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${EDGE_CACHE_S}` },
      })));
      headers.set("Content-Type", "application/json");
      return new Response(encoded, { status: 200, headers });
    };

    if (url.pathname === "/v1/servers") return edge("/v1/servers", async () => (await stub.snapshot()) ?? undefined, "snapshot");

    const m = /^\/v1\/servers\/([a-z0-9-]{1,40})\/history$/.exec(url.pathname);
    if (m) {
      const raw = url.searchParams.get("days");
      const days = raw === null ? MAX_HISTORY_DAYS : Number(raw);
      if (!/^\d+$/.test(raw ?? "90") || days < 1 || days > MAX_HISTORY_DAYS) {
        return text(`days must be 1 to ${MAX_HISTORY_DAYS}`, 400);
      }
      const id = m[1]!;
      return edge(`/v1/servers/${id}/history?days=${days}`, async () => {
        const history = await stub.history(id, days);
        if (history === "unknown") return undefined;
        return history === null ? null : { id, days: history };
      }, "history");
    }
    return text("not found", 404);
  },

  // A watchdog: the rounds run on the object's own alarm, and this only sets
  // it again if it was ever lost.
  async scheduled(_controller, env): Promise<void> {
    await env.STATUS.getByName("monitor").ensureRunning();
  },
} satisfies ExportedHandler<Env>;
