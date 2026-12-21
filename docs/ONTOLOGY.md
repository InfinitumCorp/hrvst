# HRVST Ontology

A Databricks-style ("Unity Ontology") semantic layer for HRVST: define once how the
business data connects and how each metric is calculated, so AI agents stop guessing
where to look and how to compute an answer. Everything here is real TypeScript/Node
code under `src/ontology/`, with no simulation.

| File | What it holds |
| --- | --- |
| `src/ontology/types.ts` | The definitions: object types, link types, metrics, actions, policies, lineage edges, audit entries, instances |
| `src/ontology/registry.ts` | `OntologyRegistry`: validated registration, schema versions, deprecation, version history |
| `src/ontology/store.ts` | `OntologyStore`: typed objects, typed links with cardinality, governed metric aggregation, snapshot/restore, atomic save/load |
| `src/ontology/graph.ts` | `LineageGraph`: object- and field-level lineage, impact analysis, provenance |
| `src/ontology/audit.ts` | `AuditLog`: append-only, SHA-256 hash-chained audit trail (optional JSON Lines file) |
| `src/ontology/actions.ts` | `ActionExecutor`: typed parameters, RBAC/ABAC row and column policies, pre-conditions, dry-run, audit |
| `src/ontology/query.ts` | `OntologyQuery`: filtered search, indexes, neighbours, reachable sets, depth-limited paths |
| `src/ontology/hrvst.ts` | The HRVST domain seed (object types, links, metrics, actions) and the live board projection |
| `src/ontology/api.ts` | The HTTP/agent surface: `ontologyRoute()`, tool descriptors, the HRVST commit path |

## Object types (Unity Catalog style)

An object type has a name, a schema `version`, a `primaryKey` (string or number,
required, never changed by an update), typed `properties`, optional `metadata`
(description), `tags`, and deprecation state. Property types are `string`, `number`,
`boolean`, `datetime` (ISO 8601) and `json`; a property may be `required` and may have
a `defaultValue`.

The registry validates every definition on registration: names, versions (a change
needs a higher version; one canonical definition per name and version), property
types, defaults, primary key, link cardinality, metric computation and action
schemas. Every registration, upgrade and deprecation is kept in `versionHistory()`.

`validateObject(type, properties)` runs on registration of the type and on every
write: undeclared properties are rejected, `NaN`/`Infinity` numbers are rejected, and
datetimes must be ISO strings. Deprecated types refuse new objects.

## Links

A link type is typed and directional: `sourceType` -> `targetType`, with a
`cardinality` of `one-to-one`, `one-to-many`, `many-to-one` or `many-to-many`, an
optional description and optional typed link properties.

`store.link(linkType, sourceId, targetId)` checks that both ends exist with the
declared types, validates link properties, and enforces cardinality (for example a
`one-to-one` link refuses a second source or target). Deleting an object removes the
links that touch it.

## Governed metrics

A metric is a named KPI with one canonical definition: an object type, a
`computation` (`count`, `sum`, `avg`, `min`, `max` or `custom`) and the property it
runs over. Changing a metric needs a new version, so two agents can never compute the
same name two different ways.

`store.aggregate(metricName, { where?, groupBy? })` returns rows of
`{ group, value, count }`. `where` is exact-match on properties; `groupBy` is one
property of the metric's object type (missing values group under `null`). The
`custom` computation is a registered function (`registerCustomComputation`).

## Lineage and provenance

`LineageGraph` keeps append-only edges (`upstreamId -> downstreamId`, types,
`transformation`, `timestamp`, optional `fieldLevel` mappings of
`upstreamField -> downstreamField`). Edge ids are unique; an edge is never rewritten.

* `impactAnalysis(objectId)` — everything downstream, transitively, with one path per
  edge followed (stops on cycles).
* `provenance(objectId)` — everything the object was derived from.
* `fieldImpact(objectId, field)` — which downstream fields depend on one field. An edge
  without field mappings is an object-level dependency, so the whole downstream object
  (`*`) is affected.

Node ids are `Type:id` (for example `Capture:cap_123`, `Metric:grant_revenue`).

## Governed actions, policies and audit

An action type is bound to one object type. It has typed `parameters`, a `kind`
(`update`, `create` or `delete`), declarative `edits` (`{ property: { param } }` or
`{ property: { value } }`) and/or a computed `apply(object, params)`, `preConditions`,
`policies` and a description.

Policies are deny-by-default and deny-wins. Each rule may select by `role` (RBAC),
by `attribute`/`attributeEquals` (ABAC) and by a row-level `condition(actor, object)`;
a matching allow rule may limit the writable properties with `columns`
(column-level policy). A policy that throws never grants access.

`ActionExecutor.plan(name, actor, request)` returns a dry run: `status: "planned"`,
`before`, `after`, `changedFields` — nothing is committed or logged.
`execute(name, actor, request, { dryRun?, commit? })` applies the change: by default to
the ontology store, or, with `commit`, to the system of record (the HTTP surface passes
`hrvstCommit`, which calls `HrvstBackend.decide/cancelMission/markDelivered`). Every
committed attempt is appended to the audit log as `applied`, `denied` or `rejected`
with the actor, action, object, parameters, the change and a reason when refused.

`AuditLog` entries are frozen, numbered (`seq`), hash-chained: each `hash` is the
SHA-256 of the canonical JSON of the entry (without `hash`) including `previousHash`,
starting from `GENESIS_HASH` (`0` × 64). `verify()` checks the whole chain; entries
are never edited or removed. With `file`, the log is mirrored as owner-only JSON Lines
and re-verified when opened — a tampered, reordered or truncated file is refused.

## Query engine

`OntologyQuery` sits over an `OntologyStore`:

* `search(type, { filters?, sort?, limit?, offset?, select? })` — filters are ANDed;
  operators are `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `contains`, `prefix`,
  `exists`, type-checked per property (datetimes compare as instants). Sorting keeps
  missing values last; `limit` is capped at 1000; `select` projects columns (the
  primary key is always kept). Returns `{ total, items }`.
* `neighbours(type, id, { linkTypes?, direction? })` — objects one link away.
* `reachable(type, id, { linkTypes?, direction?, maxDepth? })` — breadth-first set with
  shortest depth.
* `paths(from, to, { linkTypes?, direction?, maxDepth?, maxPaths? })` — simple paths
  (no repeated object), shortest first, `maxDepth` ≤ 6, `maxPaths` ≤ 100.

Indexes (equality per property, link adjacency) are rebuilt only when the store
revision changes, so repeated agent queries over an unchanged store do not rescan.

## Persistence

* `store.snapshot()` / `store.restore(snap)` — JSON-safe copy; a restore re-validates
  every object, link and cardinality and changes nothing on error.
* `store.save(file)` / `store.load(file)` — atomic (temp file + rename), mode 600.
* The action audit log persists as JSON Lines through `HRVST_ONTOLOGY_AUDIT_FILE`
  (server) or `new AuditLog({ file })`.

## The HRVST domain seed (`src/ontology/hrvst.ts`)

Object types: `Account` (person, escrow or platform, with balance), `Capture`,
`Packet`, `Mission`, `Grant`, `CreditEntry`, `Signal`.

Links: `captured` (Account -> Capture), `owns` (Account -> Packet), `refinedInto`
(Capture -> Packet, one-to-one), `followsUp` (Packet -> Packet), `posted` and
`claimed` (Account -> Mission), `submittedFor` (Packet -> Mission), `licensedAs`
(Packet -> Grant), `licensee` (Account -> Grant), `ledgerOf` (Account ->
CreditEntry), `signalled` (Packet -> Signal).

Governed metrics: `capture_count`, `packet_count`, `avg_packet_quality`,
`avg_price_credits`, `grant_revenue`, `contributor_earnings`, `platform_fees`,
`mission_rewards`, `credit_flow`, `credits_held`, `signal_count`.

Actions: `listPacket` and `keepPacket` (owner or service; price 1 to 1,000,000
credits; restricted places are never listed), `cancelMission` (buyer or service, open
missions only), `markSignalDelivered` (service only).

`projectBoard(board, registry, store, lineage)` loads `HrvstBackend.snapshot()` into a
store and records instance-level lineage (account -> capture -> packet -> grant /
mission / signal -> governed metric) and field-level links (capture `note` -> packet
`observation` -> grant `delivery`, packet `priceCredits` -> grant amounts).

Privacy: the projection never copies a capture note, a packet observation, checklist
facts, a mission brief or answers, photos, or an area. Agents see metadata, links and
numbers only.

## HTTP and agent surface (`/v1/ontology`, service token)

These routes need the HRVST service token (`Authorization: Bearer <HRVST_API_TOKEN>`);
a person's Cumulus ID token gets 403 (a person uses the `/v1/ontology/me` surface
below). Each request projects the live board; the audit log is shared across requests.

| Route | Body / query | Returns |
| --- | --- | --- |
| `GET /v1/ontology` | — | Model description: object types, link types, metrics, actions and MCP-style `tools` (name, description, route, JSON-schema `inputSchema`) |
| `POST /v1/ontology/search` | `{ objectType, filters?, sort?, limit?, offset?, select? }` | `{ total, items }` |
| `POST /v1/ontology/traverse` | `{ objectType, id, mode?, linkTypes?, direction?, maxDepth?, maxPaths?, to? }` | `{ mode, items }` or `{ mode, paths }` |
| `POST /v1/ontology/aggregate` | `{ metric, where?, groupBy? }` | `{ metric, rows }` |
| `POST /v1/ontology/lineage` | `{ objectType, id, direction?: "downstream" \| "upstream", field? }` | impact/provenance (`affectedObjectIds`, `totalAffected`, `paths`) or field refs |
| `POST /v1/ontology/actions/:name` | `{ objectId?, params?, dryRun? }` | the `ActionResult` (`planned`, `applied`, `denied`, `precondition_failed`, `invalid`, `not_found`) |
| `GET /v1/ontology/audit` | `?objectType=&objectId=&actor=&actionName=` | `{ entries, head, verify }` |

`traverse` modes: `neighbours` (default), `reachable` (with `maxDepth`) and `paths`
(needs `to: { objectType, id }`, plus `maxDepth`, `maxPaths`).

Status codes: 200 planned/applied, 400 invalid request, 403 policy denial, 404 unknown
object type/metric/object/action (and a lineage query for an object that does not
exist), 409 failed pre-condition, 405 wrong method.

Actions with `dryRun: true` return the plan and change nothing. Without it, an
applied action is committed to `HrvstBackend` first (and saved like any write), then
answered; a refusal is logged to the audit chain with outcome `rejected` or `denied`.

Example (agent):

```sh
curl -s -H "authorization: Bearer $HRVST_API_TOKEN" http://localhost:8787/v1/ontology

curl -s -H "authorization: Bearer $HRVST_API_TOKEN" -H "content-type: application/json" \
  -d '{"metric":"grant_revenue","groupBy":"terms"}' \
  http://localhost:8787/v1/ontology/aggregate

curl -s -H "authorization: Bearer $HRVST_API_TOKEN" -H "content-type: application/json" \
  -d '{"objectId":"pkt_123","params":{"priceCredits":40},"dryRun":true}' \
  http://localhost:8787/v1/ontology/actions/listPacket
```

### Person-scoped surface (`/v1/ontology/me`, signed-in Cumulus ID)

The same model is served per person under `/v1/ontology/me/...`. The server projects
`HrvstBackend.snapshotFor(cid)` instead of the whole board, so the domain's existing
row- and column-level view applies: the person's own account, captures, packets,
missions (open ones and their own), grants and credit lines. Other people appear as
`anonymous` (never as an Account object; links and lineage edges whose other end was
hidden are skipped, so no hidden id leaks through them) and a third party never sees a
claimed mission that is not theirs. Nothing private (notes, observations, briefs,
answers, photos) is projected, exactly as on the service surface.

- `GET /v1/ontology/me` — the model description plus `scope: { view: "person", actor: cid }`;
  its `tools` point at the `/me` routes.
- `POST /v1/ontology/me/search | traverse | aggregate | lineage` — same bodies as above,
  over the person's slice only. Another person's object is 0 rows / 404, never an empty
  success that hides whether it exists. Metrics count only the person's rows (their
  packets, their balance, their grants).
- `POST /v1/ontology/me/actions/:name` — the person actor runs the governed actions and
  the existing policies decide: their own packet can be listed or kept, a buyer can
  cancel their own mission, a claimer or a licensee cannot touch someone else's object,
  service-only actions are denied, and an object outside their view is `not_found`. An
  applied action commits to `HrvstBackend` and is saved like any write.
- `GET /v1/ontology/me/audit` — only the caller's own audit entries; the `actor` query
  parameter is ignored. The chain still verifies over the whole log.

The service token is refused on `/me` (403), and a person's token is refused on the
service routes (403); neither surface can be asked to act as someone else.

## Extending it

1. Register the definition on the registry (`registerObjectType`, `registerLinkType`,
   `registerMetric`, `registerAction`) with a bumped `version` when changing one.
2. Project your instances into an `OntologyStore` (`createObject`, `link`) and record
   lineage edges on a `LineageGraph`.
3. For a new governed action that must change the real system, add a `case` to
   `hrvstCommit` (or pass your own `commit` function to `ActionExecutor.execute`).
4. Add tests under `test/ontology-*.test.ts` and list them in the `test` script of
   `package.json`.

## Tests

`npm test` runs `test/ontology-registry.test.ts`, `test/ontology-store.test.ts`,
`test/ontology-actions.test.ts`, `test/ontology-query.test.ts`,
`test/ontology-hrvst.test.ts`, `test/ontology-api.test.ts` and
`test/ontology-person.test.ts`; `npm run typecheck` checks the types.
