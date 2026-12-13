import { normalizeCode, type Snapshot, type WatchCommand, type WatchItem, type WatchReply } from "../../api/watch";
import { pairingAllowed, type PairLocation } from "../../api/pairingOrigin";

const validTime = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const metric = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0 ? value : null;

function parseSnapshot(data: Snapshot): Snapshot {
  if (!validTime(data.sampledAtMs) || !validTime(data.expiresAtMs) ||
      !Array.isArray(data.items) || data.items.length > 12) throw new Error();
  // Forward only public fields, never response bodies or error diagnostics.
  const items = data.items.map(({ name, core, mcVersion, state, playersOnline, playersMax, uptimeSeconds, tps }): WatchItem => {
    if (![name, core, mcVersion].every(v => typeof v === "string")) throw new Error();
    return { name, core, mcVersion,
      state: ["running", "starting", "stopping", "stopped"].includes(state) ? state : "unknown",
      playersOnline: metric(playersOnline), playersMax: metric(playersMax),
      uptimeSeconds: metric(uptimeSeconds), tps: metric(tps) };
  });
  return { sampledAtMs: data.sampledAtMs, expiresAtMs: data.expiresAtMs, items };
}

type EndReason = Extract<WatchReply, { kind: "ended" }>["reason"];

// Owned by one dedicated worker. Its only lifetime is this visit. No console
// client, DOM storage, ambient credentials or main-window fetch wrapper.
export function watchSession(send: (reply: WatchReply) => void, origin: PairLocation) {
  let token = "";
  let expires = 0;
  let paused = false;
  let closed = false;
  let failures = 0;
  let limitedUntil = 0;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let current: AbortController | undefined;

  function end(reason: EndReason) {
    if (closed) return;
    closed = true;
    token = "";
    current?.abort();
    clearTimeout(poll);
    clearTimeout(deadline);
    send({ kind: "ended", reason });
  }

  function limit(ms: number) {
    expires = expires ? Math.min(ms, expires) : ms;
    clearTimeout(deadline);
    if (expires <= Date.now()) { end("expired"); return false; }
    deadline = setTimeout(() => end("expired"), Math.min(2_147_483_647, expires - Date.now()));
    return true;
  }

  async function read(code?: string) {
    if (closed || current || (!code && (!token || paused))) return;
    if (expires && expires <= Date.now()) return end("expired");
    clearTimeout(poll);
    if (limitedUntil > Date.now()) {
      poll = setTimeout(() => void read(), limitedUntil - Date.now());
      send({ kind: "offline", retrySeconds: Math.ceil((limitedUntil - Date.now()) / 1000) });
      return;
    }
    const request = new AbortController();
    current = request;
    const timeout = setTimeout(() => request.abort(), 12000);
    let delay = 10000;
    try {
      const response = await fetch(code ? "/api/v1/watch/redeem" : "/api/v1/watch/status", {
        mode: "same-origin", credentials: "omit", cache: "no-store", redirect: "error",
        referrerPolicy: "same-origin", signal: request.signal,
        ...(code ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) }
          : { method: "GET", headers: { Authorization: "Bearer " + token } }),
      });
      if (closed || request !== current) return;
      if (response.status === 401 || response.status === 403) return end(code ? "invalid" : "denied");
      if (response.status === 429) {
        if (code) return end("limited");
        const retrySeconds = Number(response.headers.get("retry-after"));
        limitedUntil = Date.now() + (Number.isSafeInteger(retrySeconds) && retrySeconds > 0 ? retrySeconds : 60) * 1000;
      }
      if (response.status !== 200) throw new Error();
      const data = await response.json();
      if (closed || request !== current) return;
      request.signal.throwIfAborted();
      if (code) {
        if (typeof data.token !== "string" || !/^[a-f0-9]{64}$/.test(data.token) || !validTime(data.expiresAtMs)) throw new Error();
        if (!limit(data.expiresAtMs)) return;
        token = data.token;
        send({ kind: "started", expiresAtMs: expires });
        delay = 0;
      } else {
        const snapshot = parseSnapshot(data);
        if (!limit(snapshot.expiresAtMs)) return;
        failures = 0;
        send({ kind: "snapshot", snapshot: { ...snapshot, expiresAtMs: expires } });
      }
    } catch {
      if (closed || request !== current) return;
      if (code) return end("unavailable"); // Never replay a single-use code.
      delay = Math.max(limitedUntil - Date.now(), Math.min(60000, 10000 * 2 ** Math.min(3, failures++)));
      send({ kind: "offline", retrySeconds: Math.ceil(delay / 1000) });
    } finally {
      clearTimeout(timeout);
      if (request === current) {
        current = undefined;
        if (!closed && !paused && token) poll = setTimeout(() => void read(), delay);
      }
    }
  }

  return (command: WatchCommand) => {
    if (closed) return;
    if (!pairingAllowed(origin).ok) return end("unsafe");
    if (command.kind === "redeem") {
      if (token || current) return;
      const code = normalizeCode(command.code);
      if (!code) return end("invalid");
      void read(code);
    } else if (command.kind === "pause") {
      paused = true;
      clearTimeout(poll);
      if (token) {
        current?.abort();
        current = undefined;
      }
    } else {
      if (command.kind === "resume") paused = false;
      void read();
    }
  };
}
