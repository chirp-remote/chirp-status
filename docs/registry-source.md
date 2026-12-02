# Where the list of servers comes from

The monitor probes the servers its registry lists. The registry is deployment
data, so it is kept with the deployment and not in this repository.

## Sources

| Source | What it is | Used when |
| --- | --- | --- |
| `REGISTRY_JSON` | A Worker secret holding the registry document. | Always, when it is set. |
| `REGISTRY_URL` | A variable holding an HTTPS address that serves the same document. | Only when `REGISTRY_JSON` is not set. Kept for the transition. |

A secret is the private source because it is encrypted, cannot be read back
once set, and appears neither in the repository nor in the Worker's
configuration file. Both sources carry the same document and are checked by the
same rules (`src/registry.ts`), so moving from one to the other changes nothing
in what the monitor does. The code is in `src/source.ts`.

## Document format

```json
{
  "servers": [
    {
      "id": "quiet-lantern", "kind": "node", "url": "https://node.example.org",
      "operator": "Example", "github": "example-ops", "added": "2026-10-01"
    }
  ]
}
```

`url` is where a probe asks for `/healthz`: it is the address the probe
reaches, whatever path the deployment gives it. The probe follows no redirect,
accepts only HTTPS to a named domain, and does not read the response body.
`id` is the server's public name.

## What is public

The API and the page report each server by `id`, with its state, uptime,
latency and history. No other field of the registry is reported, and the
probe's `User-Agent` is the tool's name only. Errors name the layer that failed
(`timeout`, `status`, `other`), never an address or a response.

## When the source fails

- A list that loads and checks replaces the one in use, and is kept in the
  monitor's storage.
- A list that does not load, or does not check as a whole, leaves the last good
  one in use. The reason is logged for the operator and is not in any response.
- If there has never been a good list, `/v1/servers` and the history answer
  `503` and say only that the list is not known yet.
