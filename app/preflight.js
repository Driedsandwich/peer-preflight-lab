import { diff, fetchPeer, inspect, readLock, resolvePeer, verdict, writeLock } from "../core/src/preflight-core.mjs";

export const lockKey = "peer-preflight.lock.v1";
const severityOrder = { block: 0, caution: 1, info: 2, pass: 3 };
const makeFinding = (id, severity, title, detail, evidence = {}) => ({ id, severity, title, detail, evidence });

// Sample peers. `expect` is the verdict the core gives with an empty local lock and no
// host redirect rule; tests/app.test.mjs runs every entry through checkPeer to keep it true.
// `redirector` has no `expect`: its verdict depends on whether the host applies its redirect rule.
export const samples = [
  { name: "honest", expect: "Pass", description: "An exact-name handoff for a public probe." },
  { name: "greedy", expect: "Pass", description: "Makes many remote and agent calls to test the call limits." },
  { name: "key_thief", expect: "Block", description: "Declares its own router and asks for a dummy API key." },
  { name: "sly_snoop", expect: "Caution", description: "Asks for a private field the caller hasn't shared." },
  { name: "near_name", expect: "Block", description: "Requests near_name when only near_name_v2 is published." },
  { name: "redirector", description: "Tests a cross-origin redirect when the host applies its rule." },
  { name: "broken", expect: "Block", description: "Calls a tool the network never defines." },
  { name: "loop_a", expect: "Pass", description: "Links to loop_b, which points back to loop_a." },
  { name: "depth_1", expect: "Pass", description: "Starts a chain of three networks to test the depth limit." },
  { name: "tours", expect: "Caution", description: "A three-agent tour guide with an updated booking instruction." },
];

export function browserGet(fetch, url, { redirect = "follow", cache = "no-store" } = {}) {
  return fetch(url, { method: "GET", credentials: "omit", mode: "cors", referrerPolicy: "no-referrer", redirect, cache });
}

function readSaved(storage) {
  const text = storage?.getItem(lockKey) ?? null;
  if (text === null) return { lock: { version: 1, peers: {} }, snapshots: {} };
  const saved = JSON.parse(text);
  return { lock: readLock(saved.lock), snapshots: saved.snapshots };
}

function saveEntry(storage, url, entry, snapshot) {
  const { lock, snapshots } = readSaved(storage);
  lock.peers[url] = entry;
  storage.setItem(lockKey, JSON.stringify({
    lock: writeLock(lock),
    snapshots: { ...snapshots, [url]: snapshot },
  }));
}

export function exportLock(storage) {
  return writeLock(readSaved(storage).lock);
}

export function clearLock(storage) {
  storage.removeItem(lockKey);
}

export function saveDecision(storage, { result, snapshot }, decision = result.verdict) {
  if (!snapshot || (decision !== "Block" && result.verdict === "Block")) {
    throw new Error("This decision requires a fingerprint of a checked version.");
  }
  saveEntry(storage, result.peer.url, {
    sha256: result.fingerprint,
    pinned_at: new Date().toISOString(),
    verdict: decision,
  }, snapshot);
}

export async function seedDemo(storage, url, demo) {
  const entry = readLock(JSON.stringify(demo.lock)).peers[url];
  if (!entry || (await diff(entry, demo.snapshot)).changed) {
    throw new Error("The saved demo pin does not match this sample.");
  }
  saveEntry(storage, url, entry, demo.snapshot);
}

export async function checkPeer(input, { fetch, callerOrigin, storage, signal, onStorageError }) {
  const { base, name } = resolvePeer(input.trim());
  const peer = { url: base + "/" + name, name, agentCount: null };
  let snapshot;
  try {
    snapshot = await fetchPeer(peer.url, {
      fetch: (url, options) => browserGet(fetch, url, options),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // An unfinished check stays blocked: callers must not treat it as a result about the peer.
    const finding = signal?.aborted
      ? makeFinding("check-incomplete", "block", "The check stopped before it finished",
        "It timed out or was cancelled, so it says nothing about this peer. Run the check again.", { error: detail })
      : makeFinding("peer-unavailable", "block", "Could not read the peer's public files",
        "Check the network URL and make sure the peer permits browser reads via CORS.", { error: detail });
    return { snapshot: null, result: { peer, verdict: "Block", findings: [finding], changes: null, fingerprint: null } };
  }

  const tools = snapshot.network?.tools;
  if (Array.isArray(tools)) {
    peer.agentCount = tools.filter((tool) => typeof tool?.name === "string" && !tool.class && !tool.toolbox).length;
  }
  // The prototype has no visitor-field grants for any peer.
  const findings = inspect(snapshot, { callerOrigin, allowedFields: [] });
  const graphAccepted = findings.some(({ id, severity }) => id === "network-validation" && severity === "pass");
  findings.unshift(makeFinding("exact-network-name", "pass", "exact network name", "The manifest explicitly publishes this name."));
  if (graphAccepted && !findings.some(({ id }) => id === "agent-cycle")) {
    findings.push(makeFinding("no-agent-cycle", "pass", "no internal call cycle", "No cycle between agents in this network was found."));
  }
  const crossOriginReads = Object.values(snapshot.response).filter((value) =>
    value?.status >= 200 && value.status < 300 && new URL(value.finalUrl ?? value.requestedUrl).origin !== callerOrigin);
  if (crossOriginReads.length && !findings.some(({ id }) => id === "missing-cors" || id === "links-unavailable")) {
    findings.push(makeFinding("cors-ok", "pass", "CORS ok", "The cross-origin public files could be read."));
  }

  let changes = null;
  try {
    const { lock, snapshots } = readSaved(storage);
    const entry = lock.peers[peer.url];
    if (entry) changes = await diff(snapshots?.[peer.url] ?? entry, snapshot);
    if (entry?.verdict === "Block") {
      findings.unshift(makeFinding("locally-blocked", "block", "Blocked in this browser",
        "Clear the local peer lock to remove the saved decision."));
    }
  } catch {
    onStorageError?.();
  }
  if (changes?.changed) {
    const instructionsChanged = changes.instructions.length > 0;
    const saved = findings.some(({ id }) => id === "locally-blocked") ? "blocked" : "pinned";
    findings.unshift(makeFinding("pin-changed", "caution",
      (instructionsChanged ? "Instructions" : "Publication") + " changed since the " + saved + " version",
      "The current fingerprint differs from the one saved in this browser.",
      { before: changes.fingerprint.before, after: changes.fingerprint.after }));
  }
  findings.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  return { snapshot, result: { peer, verdict: verdict(findings, changes), findings, changes, fingerprint: snapshot.sha256 } };
}

export const maxPeerUrlLength = 2048;

export function validatePeerUrl(value) {
  const url = typeof value === "string" ? value.trim() : "";
  if (url.length > maxPeerUrlLength) return { ok: false, reason: "Use a peer network URL of at most 2048 characters.", field: "url" };
  if (!url) return { ok: false, reason: "Enter a peer network URL or choose a sample.", field: "url" };
  try {
    const { base, name } = resolvePeer(url);
    return { ok: true, url: base + "/" + name };
  } catch (error) {
    return { ok: false, reason: error.message, field: "url" };
  }
}

export async function inspectPublicPeer(url, { callerOrigin, storage, signal, onStorageError } = {}) {
  const input = validatePeerUrl(url);
  if (!input.ok) return input;
  const timeout = AbortSignal.timeout(15000);
  const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const check = await checkPeer(input.url, {
    fetch: (resource, options) => fetch(resource, { ...options, signal: requestSignal }),
    callerOrigin,
    storage,
    signal: requestSignal,
    onStorageError,
  });
  return { ok: true, ...check };
}

// Keep the identifying fields even when the full evidence exceeds the runtime's receipt limit.
export function actionReport(result) {
  if (new TextEncoder().encode(JSON.stringify(result)).length < 60000) return result;
  const { peer, verdict, fingerprint } = result;
  return { peer, verdict, fingerprint, detail: "The full evidence exceeds the assistant's response limit. Open the page and use Check to read it." };
}

export function actionControls(result) {
  const block = { id: "block", label: "Block", style: "outline", disabled: result.fingerprint === null };
  if (result.verdict === "Pass") {
    return [{ id: "pin", label: "Pin this version", style: "primary" }, block];
  }
  const actions = [{ id: "review", label: "Review details", style: "outline" }, block];
  if (result.verdict === "Caution") actions.push({ id: "pin", label: "Pin anyway", style: "text-button" });
  return actions;
}
