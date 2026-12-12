/** A configured address with a slash on the end ("https://architect.example/") must not make "//v1/...". */
const base = (url: string) => url.replace(/\/+$/, "");

/**
 * Hand a queued HRVST fault to a running :\ARCHITECT\ server.
 * Architect's own policy still pauses before irreversible actions.
 */
export async function deliverFault(opts: {
  hrvstUrl: string;
  architectUrl: string;
  hrvstToken?: string;
  architectToken?: string;
  signalId: string;
  goal: string;
  packetId: string;
}): Promise<{ runId?: string }> {
  const headers = (token?: string) => ({
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });
  const response = await fetch(`${base(opts.architectUrl)}/v1/signals/hrvst`, {
    method: "POST",
    headers: headers(opts.architectToken),
    body: JSON.stringify({
      type: "fault",
      payload: { packetId: opts.packetId, goal: opts.goal, source: "hrvst" },
    }),
  });
  if (!response.ok) {
    // Free the connection now instead of at garbage collection.
    await response.body?.cancel().catch(() => {});
    throw new Error(`architect ${response.status}`);
  }
  // The fault is with Architect now. A reply with no body (202/204), or one that is not JSON, must not
  // stop the round: the fault would stay waiting and be handed to Architect again on every later round.
  const reply = await response.text();
  let parsed: unknown;
  try {
    parsed = reply.trim() ? JSON.parse(reply) : {};
  } catch {
    return {};
  }
  return { runId: runIdFrom(parsed) };
}

/**
 * The run id HRVST can keep: text or a whole number, trimmed, at most 200 characters (HRVST refuses
 * anything else with 400, which would leave the fault waiting and send it to Architect again).
 */
function runIdFrom(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== "object") return undefined;
  const raw = (parsed as { runId?: unknown }).runId;
  const id = typeof raw === "string" ? raw.trim() : Number.isSafeInteger(raw) ? String(raw) : "";
  return id && id.length <= 200 ? id : undefined;
}

/**
 * Hand every pending HRVST fault to Architect, then mark each one delivered in HRVST
 * so it is not sent twice. Needs the HRVST service token; stops at the first failure.
 */
export async function deliverPending(opts: {
  hrvstUrl: string;
  architectUrl: string;
  hrvstToken?: string;
  architectToken?: string;
}): Promise<string[]> {
  const auth: Record<string, string> = opts.hrvstToken ? { authorization: `Bearer ${opts.hrvstToken}` } : {};
  const board = await fetch(`${base(opts.hrvstUrl)}/v1/board`, { headers: auth });
  if (!board.ok) {
    await board.body?.cancel().catch(() => {});
    throw new Error(`hrvst ${board.status}`);
  }
  const { signals } = (await board.json()) as {
    signals: Array<{ id: string; goal: string; packetId: string; delivered: boolean }>;
  };
  const done: string[] = [];
  for (const signal of signals.filter((s) => !s.delivered)) {
    const { runId } = await deliverFault({ ...opts, signalId: signal.id, goal: signal.goal, packetId: signal.packetId });
    const marked = await fetch(`${base(opts.hrvstUrl)}/v1/signals/${encodeURIComponent(signal.id)}/delivered`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify(runId ? { architectScoreId: runId } : {}),
    });
    // 404: the owner deleted the packet while it was on its way, and HRVST dropped the waiting fault. Nothing
    // is left to mark; the rest of the round still goes out.
    if (marked.status === 404) {
      await marked.body?.cancel().catch(() => {});
      continue;
    }
    if (!marked.ok) {
      await marked.body?.cancel().catch(() => {});
      throw new Error(`hrvst mark ${signal.id}: ${marked.status}`);
    }
    await marked.body?.cancel().catch(() => {});
    done.push(signal.id);
  }
  return done;
}
