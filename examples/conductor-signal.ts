/**
 * Hand a queued HRVST fault to a running /CNDCTR/ server.
 * Conductor's own policy still pauses before irreversible actions.
 *
 * Every request has a deadline (`timeoutMs`, default 15 s), so a stalled server cannot hang a run. The
 * fault's id goes with it as `Idempotency-Key`, so if marking it delivered in HRVST fails after Conductor
 * took it, the retry on the next run can be recognised as the same fault.
 */
export async function deliverFault(opts: {
  hrvstUrl: string;
  conductorUrl: string;
  hrvstToken?: string;
  conductorToken?: string;
  signalId: string;
  goal: string;
  packetId: string;
  timeoutMs?: number;
}): Promise<{ runId?: string }> {
  const headers = (token?: string) => ({
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });
  const response = await fetch(`${opts.conductorUrl}/v1/signals/hrvst`, {
    method: "POST",
    headers: { ...headers(opts.conductorToken), "idempotency-key": opts.signalId },
    body: JSON.stringify({
      type: "fault",
      payload: { packetId: opts.packetId, goal: opts.goal, source: "hrvst" },
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
  });
  if (!response.ok) {
    // Free the connection now instead of at garbage collection.
    await response.body?.cancel().catch(() => {});
    throw new Error(`conductor ${response.status}`);
  }
  const body = (await response.json().catch(() => ({}))) as { runId?: unknown } | null;
  return typeof body?.runId === "string" ? { runId: body.runId } : {};
}

/**
 * Hand every pending HRVST fault to Conductor, then mark each one delivered in HRVST
 * so it is not sent twice. Needs the HRVST service token; stops at the first failure.
 */
export async function deliverPending(opts: {
  hrvstUrl: string;
  conductorUrl: string;
  hrvstToken?: string;
  conductorToken?: string;
  timeoutMs?: number;
}): Promise<string[]> {
  const auth: Record<string, string> = opts.hrvstToken ? { authorization: `Bearer ${opts.hrvstToken}` } : {};
  const deadline = () => AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  const board = await fetch(`${opts.hrvstUrl}/v1/board`, { headers: auth, signal: deadline() });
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
    const marked = await fetch(`${opts.hrvstUrl}/v1/signals/${signal.id}/delivered`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify(runId ? { architectScoreId: runId } : {}),
      signal: deadline(),
    });
    // 404: the owner deleted the packet meanwhile and the fault was withdrawn; carry on with the rest.
    await marked.body?.cancel().catch(() => {});
    if (marked.status === 404) continue;
    if (!marked.ok) throw new Error(`hrvst mark ${signal.id}: ${marked.status}`);
    done.push(signal.id);
  }
  return done;
}

/**
 * Run the bridge: `node --experimental-strip-types examples/conductor-signal.ts [--every <minutes>]`.
 * Reads HRVST_URL, CONDUCTOR_URL, HRVST_API_TOKEN and CONDUCTOR_TOKEN (legacy ARCHITECT_URL / ARCHITECT_TOKEN still accepted). Once by default; with --every it
 * keeps going, and a failed run is logged and tried again at the next interval.
 */
const self = process.argv[1] ?? "";
if (self.endsWith("conductor-signal.ts") || self.endsWith("conductor-signal.js")) {
  const hrvstUrl = process.env.HRVST_URL?.replace(/\/+$/, "");
  const conductorUrl = (process.env.CONDUCTOR_URL ?? process.env.ARCHITECT_URL)?.replace(/\/+$/, "");
  if (!hrvstUrl || !conductorUrl) {
    console.error("set HRVST_URL and CONDUCTOR_URL (and HRVST_API_TOKEN, CONDUCTOR_TOKEN as needed)");
    process.exit(2);
  }
  const at = process.argv.indexOf("--every");
  const minutes = at >= 0 ? Number(process.argv[at + 1]) : 0;
  if (at >= 0 && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440)) {
    console.error("--every takes a whole number of minutes from 1 to 1440");
    process.exit(2);
  }
  const opts = { hrvstUrl, conductorUrl, hrvstToken: process.env.HRVST_API_TOKEN, conductorToken: process.env.CONDUCTOR_TOKEN ?? process.env.ARCHITECT_TOKEN };
  let running = false;
  const once = async () => {
    // A slow run is never overlapped by the next one, which would hand the same faults over twice.
    if (running) return true;
    running = true;
    try {
      const done = await deliverPending(opts);
      console.log(`${new Date().toISOString()} delivered ${done.length} fault(s)${done.length ? `: ${done.join(", ")}` : ""}`);
      return true;
    } catch (error) {
      console.error(`${new Date().toISOString()} delivery failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      running = false;
    }
  };
  if (!minutes) process.exitCode = (await once()) ? 0 : 1;
  else {
    await once();
    setInterval(once, minutes * 60_000);
  }
}
