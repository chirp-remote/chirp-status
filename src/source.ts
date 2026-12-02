// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fabrintek Engenharia Digital Ltda

// Where the list of servers comes from, and how the monitor keeps it.
//
// Deployment details are kept out of the repository, so the list is read from
// configuration that lives with the deployment, not from a file in a public
// tree. Two sources are supported, so a deployment can move from one to the
// other without a gap:
//
//   REGISTRY_JSON  a Worker secret holding the registry document itself.
//                  Chosen over KV for the private source because a secret is
//                  encrypted, is write-only once set, never appears in the
//                  repository or in the Worker's configuration file, and
//                  needs no namespace to be created and bound. It suits a
//                  list of this size; a list that outgrew a secret would move
//                  to KV behind this same function.
//   REGISTRY_URL   an HTTPS address that serves the same document. Used only
//                  when REGISTRY_JSON is not set. It is the earlier source and
//                  is kept for the transition.
//
// The document has the same format in both: see parseServers.

import { parseServers, type Server } from "./registry";

export interface SourceEnv {
  REGISTRY_JSON?: string;
  REGISTRY_URL?: string;
}

/** How long a fetched list is used before it is read again. */
export const REGISTRY_FOR_MS = 5 * 60 * 1000;

/** How long the address source has to answer. */
const FETCH_TIMEOUT_MS = 10_000;

export interface CachedRegistry {
  fetchedAt: number;
  servers: Server[];
}

/** Reads and checks the list from the configured source. The errors it throws
 * say which layer failed and never carry an address or a response body, so
 * that nothing logged or shown can name where the list lives. */
export async function loadRegistry(
  env: SourceEnv,
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
): Promise<Server[]> {
  if (env.REGISTRY_JSON) {
    let doc: unknown;
    try {
      doc = JSON.parse(env.REGISTRY_JSON);
    } catch {
      throw new Error("the configured registry is not valid JSON");
    }
    return parseServers(doc);
  }
  if (env.REGISTRY_URL) {
    const resp = await fetcher(env.REGISTRY_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "error" });
    if (!resp.ok) throw new Error(`the registry source answered ${resp.status}`);
    return parseServers(await resp.json());
  }
  throw new Error("no registry source is configured");
}

/** What the monitor keeps between rounds: the last list that loaded and
 * checked, in memory and in storage, so a source that fails for a while does
 * not empty the monitor. */
export interface RegistryStore {
  read(): Promise<CachedRegistry | undefined>;
  write(c: CachedRegistry): Promise<void>;
}

export class Registry {
  private cached: CachedRegistry | undefined;

  constructor(
    private readonly env: SourceEnv,
    private readonly store: RegistryStore,
    private readonly fetcher: (url: string, init: RequestInit) => Promise<Response>,
    private readonly now: () => number,
    private readonly log: (message: string) => void = console.error,
  ) {}

  /** The servers, or null when there has never been a list to use: the
   * monitor does not know, and says so. A list that does not load or does not
   * check keeps the last one that did. */
  async servers(): Promise<Server[] | null> {
    const now = this.now();
    this.cached ??= await this.store.read();
    if (this.cached && now - this.cached.fetchedAt < REGISTRY_FOR_MS) return this.cached.servers;
    try {
      const servers = await loadRegistry(this.env, this.fetcher);
      this.cached = { fetchedAt: now, servers };
      await this.store.write(this.cached);
    } catch (e) {
      // The reason is logged for the operator; it never reaches a response.
      this.log(`chirp-status: keeping the last list: ${(e as Error).message}`);
      if (this.cached) this.cached = { ...this.cached, fetchedAt: now };
    }
    return this.cached?.servers ?? null;
  }
}
