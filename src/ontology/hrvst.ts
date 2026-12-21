/**
 * The HRVST domain as an ontology: object types, typed links, governed metrics and
 * actions for accounts, captures, packets, missions, grants, credit lines and
 * Architect signals, plus a projection that loads the live board (HrvstBackend.snapshot())
 * into an OntologyStore and records instance- and field-level lineage
 * (account -> capture -> packet -> grant / mission / signal -> governed metric).
 *
 * Privacy: the projection never copies a capture's note, a packet's observation, checklist
 * facts, a mission brief or answers, photos, or an area. Agents see metadata, links and
 * numbers only; the words stay behind the HRVST API and its owner checks.
 */
import { OntologyRegistry } from './registry.ts';
import { OntologyStore } from './store.ts';
import { LineageGraph } from './graph.ts';
import { OntologyQuery } from './query.ts';
import { AuditLog } from './audit.ts';
import { ActionExecutor } from './actions.ts';
import type { Board } from '../types.ts';
import { ANONYMOUS } from '../domain.ts';
import type { LineageEdge, PolicyRule } from './types.ts';

export const HRVST_ONTOLOGY_VERSION = 1;

/** Accounts HRVST runs itself; never a person. */
const HOUSE_ACCOUNTS = new Set(['escrow', 'platform']);

const str = { type: 'string' } as const;
const reqStr = { type: 'string', required: true } as const;
const num = { type: 'number' } as const;
const reqNum = { type: 'number', required: true } as const;
const dt = { type: 'datetime' } as const;
const reqDt = { type: 'datetime', required: true } as const;
const bool = { type: 'boolean' } as const;

const ownerOrService = (columns: string[]): PolicyRule[] => [
  { role: 'service', description: 'HRVST service token' },
  {
    role: 'person',
    condition: ({ actor, object }) => !!object && object.owner === actor,
    columns,
    description: 'the packet owner',
  },
];

/** Registers the HRVST object types, links, metrics and actions on registry. */
export function registerHrvstOntology(registry: OntologyRegistry): OntologyRegistry {
  const meta = { product: 'hrvst', source: 'HrvstBackend.snapshot' };
  registry.registerObjectType({
    name: 'Account',
    version: 1,
    primaryKey: 'id',
    metadata: { ...meta, description: 'A Cumulus ID account, or the house escrow/platform account' },
    tags: ['identity'],
    properties: { id: str, kind: { type: 'string', required: true, defaultValue: 'person' }, balance: { type: 'number', defaultValue: 0 } },
  });
  registry.registerObjectType({
    name: 'Capture',
    version: 1,
    primaryKey: 'id',
    metadata: { ...meta, description: 'A raw observation as received; its note is never projected' },
    tags: ['source', 'personal'],
    properties: {
      id: str,
      owner: reqStr,
      placeLabel: str,
      placeClass: reqStr,
      mediaKind: str,
      status: reqStr,
      category: str,
      severity: num,
      tags: { type: 'json' },
      redactions: num,
      hasPhoto: bool,
      capturedAt: reqDt,
      observedAt: dt,
    },
  });
  registry.registerObjectType({
    name: 'Packet',
    version: 1,
    primaryKey: 'id',
    metadata: { ...meta, description: 'A refined, privacy-filtered packet; its observation is never projected' },
    tags: ['record'],
    properties: {
      id: str,
      owner: reqStr,
      captureId: reqStr,
      placeLabel: str,
      status: reqStr,
      category: str,
      severity: num,
      tags: { type: 'json' },
      quality: reqNum,
      priceCredits: reqNum,
      permittedUses: { type: 'json' },
      proof: str,
      thread: str,
      followUp: str,
      hasPhoto: bool,
      createdAt: reqDt,
      expiresAt: dt,
      observedAt: dt,
    },
  });
  registry.registerObjectType({
    name: 'Mission',
    version: 1,
    primaryKey: 'id',
    metadata: { ...meta, description: 'A buyer request with a reward held in escrow; brief and answers are never projected' },
    tags: ['demand'],
    properties: {
      id: str,
      buyer: reqStr,
      claimer: str,
      title: str,
      placeClass: reqStr,
      status: reqStr,
      rewardCredits: reqNum,
      packetId: str,
      questions: num,
      createdAt: reqDt,
      claimedAt: dt,
      submittedAt: dt,
      deadline: dt,
    },
  });
  registry.registerObjectType({
    name: 'Grant',
    version: 1,
    primaryKey: 'id',
    metadata: { ...meta, description: 'A licence: one buyer may use one packet' },
    tags: ['consumer', 'money'],
    properties: {
      id: str,
      packetId: reqStr,
      licensee: reqStr,
      terms: str,
      priceCredits: reqNum,
      contributorCredits: reqNum,
      platformCredits: reqNum,
      issuedAt: reqDt,
    },
  });
  registry.registerObjectType({
    name: 'CreditEntry',
    version: 1,
    primaryKey: 'id',
    metadata: { ...meta, description: 'One Harvest Credits ledger line' },
    tags: ['money'],
    properties: { id: str, account: reqStr, delta: reqNum, reason: str, at: reqDt },
  });
  registry.registerObjectType({
    name: 'Signal',
    version: 1,
    primaryKey: 'id',
    metadata: { ...meta, description: 'A fault signal for :\\ARCHITECT\\' },
    tags: ['consumer'],
    properties: { id: str, packetId: reqStr, type: str, delivered: { type: 'boolean', required: true, defaultValue: false }, createdAt: reqDt },
  });

  const link = (name: string, sourceType: string, targetType: string, cardinality: 'one-to-one' | 'one-to-many' | 'many-to-one' | 'many-to-many', description: string) =>
    registry.registerLinkType({ name, version: 1, sourceType, targetType, cardinality, description });
  link('captured', 'Account', 'Capture', 'one-to-many', 'the person who sent the capture');
  link('owns', 'Account', 'Packet', 'one-to-many', 'the packet owner');
  link('refinedInto', 'Capture', 'Packet', 'one-to-one', 'refining a capture makes at most one packet');
  link('followsUp', 'Packet', 'Packet', 'many-to-one', 'a follow-up and the packet it looks again at');
  link('posted', 'Account', 'Mission', 'one-to-many', 'the buyer who posted the mission');
  link('claimed', 'Account', 'Mission', 'one-to-many', 'the person holding the mission');
  link('submittedFor', 'Packet', 'Mission', 'one-to-many', 'the packet currently submitted for a mission');
  link('licensedAs', 'Packet', 'Grant', 'one-to-many', 'the packet a licence covers');
  link('licensee', 'Account', 'Grant', 'one-to-many', 'the buyer holding the licence');
  link('ledgerOf', 'Account', 'CreditEntry', 'one-to-many', 'the account a credit line belongs to');
  link('signalled', 'Packet', 'Signal', 'one-to-many', 'the packet an Architect fault is about');

  const metric = (name: string, objectType: string, computation: 'sum' | 'avg' | 'count' | 'min' | 'max', property: string | undefined, description: string) =>
    registry.registerMetric({ name, version: 1, objectType, computation, property, description });
  metric('capture_count', 'Capture', 'count', undefined, 'Captures received');
  metric('packet_count', 'Packet', 'count', undefined, 'Packets made');
  metric('avg_packet_quality', 'Packet', 'avg', 'quality', 'Mean packet quality (0 to 1)');
  metric('avg_price_credits', 'Packet', 'avg', 'priceCredits', 'Mean asking price in Harvest Credits');
  metric('grant_revenue', 'Grant', 'sum', 'priceCredits', 'Harvest Credits paid for licences');
  metric('contributor_earnings', 'Grant', 'sum', 'contributorCredits', 'Contributors\' 85 percent of licence sales');
  metric('platform_fees', 'Grant', 'sum', 'platformCredits', 'The platform\'s 15 percent of licence sales');
  metric('mission_rewards', 'Mission', 'sum', 'rewardCredits', 'Mission rewards offered');
  metric('credit_flow', 'CreditEntry', 'sum', 'delta', 'Net change of Harvest Credits over the ledger lines');
  metric('credits_held', 'Account', 'sum', 'balance', 'Harvest Credits held by accounts');
  metric('signal_count', 'Signal', 'count', undefined, 'Architect fault signals');

  registry.registerAction({
    name: 'listPacket',
    version: 1,
    objectType: 'Packet',
    description: 'List a kept packet on the market at a price',
    parameters: { priceCredits: { type: 'number', required: true } },
    edits: { status: { value: 'listed' }, priceCredits: { param: 'priceCredits' } },
    preConditions: [
      { description: 'the packet is private or a draft', check: (o) => o.status === 'private' || o.status === 'draft' },
      {
        description: 'the packet is not from a restricted place (never sold)',
        check: (o) => !(Array.isArray(o.permittedUses) && o.permittedUses.some((u: unknown) => typeof u === 'string' && u.startsWith('restricted:'))),
      },
      // Same bounds as the domain (creditsIn, LIMITS.credits).
      { description: 'the price is from 1 to 1000000 credits', check: (_o, p) => Number.isFinite(p.priceCredits) && p.priceCredits >= 1 && p.priceCredits <= 1_000_000 },
    ],
    policies: ownerOrService(['status', 'priceCredits']),
  });
  registry.registerAction({
    name: 'keepPacket',
    version: 1,
    objectType: 'Packet',
    description: 'Take a packet off the market and keep it in the silo',
    parameters: {},
    edits: { status: { value: 'private' } },
    preConditions: [{ description: 'the packet is a draft or listed', check: (o) => o.status === 'draft' || o.status === 'listed' }],
    policies: ownerOrService(['status']),
  });
  registry.registerAction({
    name: 'markSignalDelivered',
    version: 1,
    objectType: 'Signal',
    description: 'The Architect bridge marks a fault handed over',
    parameters: {},
    edits: { delivered: { value: true } },
    preConditions: [{ description: 'the signal is still waiting', check: (o) => o.delivered !== true }],
    policies: [{ role: 'service', description: 'HRVST service token only' }],
  });
  registry.registerAction({
    name: 'cancelMission',
    version: 1,
    objectType: 'Mission',
    description: 'The buyer withdraws an open mission',
    parameters: {},
    edits: { status: { value: 'cancelled' } },
    preConditions: [{ description: 'the mission is open', check: (o) => o.status === 'open' }],
    policies: [
      { role: 'service', description: 'HRVST service token' },
      { role: 'person', condition: ({ actor, object }) => !!object && object.buyer === actor, columns: ['status'], description: 'the buyer' },
    ],
  });
  return registry;
}

/** A datetime the registry accepts, or undefined (so one odd stored value cannot block the projection). */
function when(v: unknown): string | undefined {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : undefined;
}

function compact<T extends Record<string, unknown>>(o: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

/** Lineage node id: object type and primary key, since ids are only unique within a type. */
export const node = (type: string, id: string): string => `${type}:${id}`;

export interface ProjectionStats {
  objects: number;
  links: number;
  lineageEdges: number;
}

/**
 * Loads board into store and lineage. The store should be empty (the projection is a full
 * rebuild, not a merge). Links whose other end is gone (an erased capture or packet) are skipped.
 *
 * The board may also be one person's view (HrvstBackend.snapshotFor(cid)): the row- and
 * column-level policies of the domain have already been applied there (other people are
 * `anonymous`, other people's captures, packets and credit lines are absent). The projection
 * keeps that slice consistent: the anonymous placeholder is never an Account, and links and
 * lineage edges whose other end was hidden are skipped, so no hidden id leaks through them.
 */
export function projectBoard(board: Board, registry: OntologyRegistry, store: OntologyStore, lineage: LineageGraph): ProjectionStats {
  const before = { objects: store.countObjects(), links: store.listLinks().length, edges: lineage.listEdges().length };
  const accounts = new Set<string>();
  const addAccount = (id: string | undefined) => {
    if (typeof id === 'string' && id && id !== ANONYMOUS && !accounts.has(id)) {
      accounts.add(id);
      store.createObject('Account', { id, kind: HOUSE_ACCOUNTS.has(id) ? id : 'person', balance: board.balances?.[id] ?? 0 });
    }
  };
  // Links are made only when both ends were projected (a hidden end is not an error).
  const linkIf = (linkType: string, sourceId: string, targetId: string) => {
    const lt = registry.getLinkType(linkType);
    if (!lt || !store.getObject(lt.sourceType, sourceId) || !store.getObject(lt.targetType, targetId)) return;
    store.link(linkType, sourceId, targetId);
  };
  for (const id of Object.keys(board.balances ?? {})) addAccount(id);
  for (const c of board.captures) addAccount(c.owner);
  for (const p of board.packets) addAccount(p.owner);
  for (const m of board.missions) {
    addAccount(m.buyer);
    addAccount(m.claimer);
  }
  for (const g of board.grants) addAccount(g.licensee);
  for (const e of board.ledger) addAccount(e.account);

  const edge = (up: string, upType: string, down: string, downType: string, transformation: string, timestamp: string, fieldLevel?: LineageEdge['fieldLevel']) => {
    const id = `${transformation}:${up}->${down}`;
    if (lineage.getEdge(id)) return;
    // Only edges between projected nodes: a person's view carries no hidden upstream or downstream ids.
    const shown = (n: string, type: string) => type === 'Metric' || (n.startsWith(`${type}:`) && !!store.getObject(type, n.slice(type.length + 1)));
    if (!shown(up, upType) || !shown(down, downType)) return;
    lineage.addEdge({ id, upstreamId: up, upstreamType: upType, downstreamId: down, downstreamType: downType, transformation, fieldLevel, timestamp });
  };
  const toMetrics = (type: string, id: string, at: string) => {
    for (const m of registry.listMetrics()) {
      if (m.objectType !== type) continue;
      edge(node(type, id), type, node('Metric', m.name), 'Metric', 'aggregate', at, m.property ? [{ upstreamField: m.property, downstreamField: 'value' }] : undefined);
    }
  };

  for (const c of board.captures) {
    store.createObject(
      'Capture',
      compact({
        id: c.id,
        owner: c.owner,
        placeLabel: c.placeLabel,
        placeClass: c.placeClass,
        mediaKind: c.mediaKind,
        status: c.status,
        category: c.category,
        severity: c.severity,
        tags: c.tags,
        redactions: Array.isArray(c.redactions) ? c.redactions.length : undefined,
        hasPhoto: !!c.photo,
        capturedAt: c.capturedAt,
        observedAt: when(c.observedAt),
      }),
    );
    linkIf('captured', c.owner, c.id);
    edge(node('Account', c.owner), 'Account', node('Capture', c.id), 'Capture', 'capture', c.capturedAt);
    toMetrics('Capture', c.id, c.capturedAt);
  }

  const packets = new Set<string>();
  const captureIds = new Set(board.captures.map((c) => c.id));
  for (const p of board.packets) {
    packets.add(p.id);
    store.createObject(
      'Packet',
      compact({
        id: p.id,
        owner: p.owner,
        captureId: p.captureId,
        placeLabel: p.placeLabel,
        status: p.status,
        category: p.category,
        severity: p.severity,
        tags: p.tags,
        quality: p.quality,
        priceCredits: p.priceCredits,
        permittedUses: p.permittedUses,
        proof: p.proof,
        thread: p.followsUp?.thread,
        followUp: p.followsUp?.status,
        hasPhoto: !!p.photo,
        createdAt: p.createdAt,
        expiresAt: when(p.expiresAt),
        observedAt: when(p.observedAt),
      }),
    );
    linkIf('owns', p.owner, p.id);
    if (captureIds.has(p.captureId)) {
      linkIf('refinedInto', p.captureId, p.id);
      edge(node('Capture', p.captureId), 'Capture', node('Packet', p.id), 'Packet', 'refine', p.createdAt, [
        { upstreamField: 'note', downstreamField: 'observation' },
        { upstreamField: 'placeLabel', downstreamField: 'placeLabel' },
        { upstreamField: 'category', downstreamField: 'category' },
        { upstreamField: 'tags', downstreamField: 'tags' },
        { upstreamField: 'severity', downstreamField: 'severity' },
        { upstreamField: 'note', downstreamField: 'quality' },
      ]);
    }
    toMetrics('Packet', p.id, p.createdAt);
  }
  for (const p of board.packets) {
    const prev = p.followsUp?.packetId;
    if (prev && prev !== p.id && packets.has(prev)) {
      linkIf('followsUp', p.id, prev);
      edge(node('Packet', prev), 'Packet', node('Packet', p.id), 'Packet', 'follow_up', p.createdAt);
    }
  }

  for (const m of board.missions) {
    store.createObject(
      'Mission',
      compact({
        id: m.id,
        buyer: m.buyer,
        claimer: m.claimer,
        title: m.title,
        placeClass: m.placeClass,
        status: m.status,
        rewardCredits: m.rewardCredits,
        packetId: m.packetId,
        questions: m.questions?.length,
        createdAt: m.createdAt,
        claimedAt: when(m.claimedAt),
        submittedAt: when(m.submittedAt),
        deadline: when(m.deadline),
      }),
    );
    linkIf('posted', m.buyer, m.id);
    if (m.claimer) linkIf('claimed', m.claimer, m.id);
    if (m.packetId && packets.has(m.packetId)) {
      linkIf('submittedFor', m.packetId, m.id);
      edge(node('Packet', m.packetId), 'Packet', node('Mission', m.id), 'Mission', 'submit', m.submittedAt ?? m.createdAt);
    }
    toMetrics('Mission', m.id, m.createdAt);
  }

  for (const g of board.grants) {
    store.createObject('Grant', compact({ ...g, followUpAskedAt: undefined }));
    linkIf('licensee', g.licensee, g.id);
    if (packets.has(g.packetId)) {
      linkIf('licensedAs', g.packetId, g.id);
      edge(node('Packet', g.packetId), 'Packet', node('Grant', g.id), 'Grant', 'license', g.issuedAt, [
        { upstreamField: 'priceCredits', downstreamField: 'priceCredits' },
        { upstreamField: 'priceCredits', downstreamField: 'contributorCredits' },
        { upstreamField: 'priceCredits', downstreamField: 'platformCredits' },
        { upstreamField: 'observation', downstreamField: 'delivery' },
      ]);
    }
    toMetrics('Grant', g.id, g.issuedAt);
  }

  for (const e of board.ledger) {
    store.createObject('CreditEntry', compact({ id: e.id, account: e.account, delta: e.delta, reason: e.reason, at: e.at }));
    linkIf('ledgerOf', e.account, e.id);
    toMetrics('CreditEntry', e.id, e.at);
  }

  for (const s of board.signals) {
    store.createObject('Signal', { id: s.id, packetId: s.packetId, type: s.type, delivered: !!s.delivered, createdAt: s.createdAt });
    if (packets.has(s.packetId)) {
      linkIf('signalled', s.packetId, s.id);
      edge(node('Packet', s.packetId), 'Packet', node('Signal', s.id), 'Signal', 'signal', s.createdAt);
    }
    toMetrics('Signal', s.id, s.createdAt);
  }

  return {
    objects: store.countObjects() - before.objects,
    links: store.listLinks().length - before.links,
    lineageEdges: lineage.listEdges().length - before.edges,
  };
}

export interface HrvstOntology {
  registry: OntologyRegistry;
  store: OntologyStore;
  lineage: LineageGraph;
  query: OntologyQuery;
  audit: AuditLog;
  actions: ActionExecutor;
  stats: ProjectionStats;
}

export interface BuildOptions {
  now?: () => Date;
  /** Owner-only JSON Lines file for the hash-chained action audit log. */
  auditFile?: string;
}

/** Builds the whole HRVST ontology over one board snapshot. */
export function buildHrvstOntology(board: Board, options: BuildOptions = {}): HrvstOntology {
  const registry = registerHrvstOntology(new OntologyRegistry({ now: options.now }));
  const store = new OntologyStore(registry, { now: options.now });
  const lineage = new LineageGraph();
  const stats = projectBoard(board, registry, store, lineage);
  const audit = new AuditLog({ now: options.now, file: options.auditFile });
  return { registry, store, lineage, query: new OntologyQuery(registry, store), audit, actions: new ActionExecutor(registry, store, audit), stats };
}
