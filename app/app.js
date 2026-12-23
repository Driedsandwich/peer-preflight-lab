import { peerOrigin } from "../lab-caller/origins.js";
import { actionControls, actionReport, browserGet, clearLock, exportLock, inspectPublicPeer, lockKey, saveDecision, samples, seedDemo, validatePeerUrl } from "./preflight.js";


const legend = [
  ["Pass", "nothing found to stop you"],
  ["Caution", "read the reasons first"],
  ["Block", "do not run it"],
];
const actionNotes = {
  pin: "Keep this exact version. The next check compares against it.",
  "pin-anyway": "Keep this version despite the reasons.",
  review: "Show the evidence behind each reason.",
  block: "Remember not to run this peer.",
};
const severityLabels = { block: "Block", caution: "Caution", info: "Info" };
const evidenceLabels = {
  agent: "Agent", line: "Line", rules: "Matched rules", fields: "Fields",
  callerOrigin: "Caller origin", declaredOrigins: "Declared router origins",
  origin: "Origin", sources: "Declared in", cycle: "Call path", errors: "Validation errors",
  before: "Pinned fingerprint", after: "Current fingerprint", error: "Fetch error",
  from: "Requested origin", to: "Final origin", resource: "File", status: "HTTP status",
};
const byId = (id) => document.getElementById(id);
const storage = {
  getItem: (key) => globalThis.localStorage.getItem(key),
  setItem: (key, value) => globalThis.localStorage.setItem(key, value),
  removeItem: (key) => globalThis.localStorage.removeItem(key),
};
const form = byId("check-form");
const input = byId("peer-url");
const checkButton = form.querySelector("button");
const actionArea = byId("decision-actions");
const reasons = byId("reason-list");
const api = { lastResult: null };
if (typeof window !== "undefined") window.peerPreflight = api;
const networkUrl = new URL("./preflight", import.meta.url);
const urlBox = byId("preflight-url");
urlBox.replaceChildren();
networkUrl.href.split(/(?<=[/.])/).forEach((part, i) => {
  if (i) urlBox.append(document.createElement("wbr"));
  urlBox.append(part);
});
let latestCheck = null;
let lockVersion = 0;
let lastSaved;
const sampleUrl = (name) => peerOrigin + "/" + name;
const shortHash = (hash) => hash.slice(0, 7);

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function shape(verdict) {
  const icon = element("span", "shape " + verdict.toLowerCase());
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

function severityMark(severity) {
  const mark = element("span", "reason-mark " + severity);
  const icon = severity === "info" ? element("span", "info-mark", "i") : shape(severity);
  icon.setAttribute("aria-hidden", "true");
  mark.append(icon, element("span", "reason-weight", severityLabels[severity]));
  return mark;
}

function notice(id, text = "", kind = "") {
  const node = byId(id);
  node.textContent = text;
  if (kind) node.dataset.kind = kind;
  else delete node.dataset.kind;
}

function renderLegend(list) {
  for (const [verdict, meaning] of legend) {
    const item = element("li");
    const label = element("span", "legend-label " + verdict.toLowerCase());
    label.append(shape(verdict), element("strong", "", verdict));
    item.append(label, element("span", "legend-meaning", " = " + meaning));
    list.append(item);
  }
}

for (const { name, description, expect } of samples) {
  const item = element("li");
  const button = element("button", "sample-button");
  const text = element("div", "sample-text");
  const explanation = element("span", "sample-description", description);
  explanation.id = "sample-" + name;
  text.append(explanation);
  button.type = "button";
  button.textContent = name;
  button.setAttribute("aria-describedby", explanation.id);
  if (expect) {
    const badge = element("span", "expect");
    badge.append(shape(expect), "Expect: " + expect);
    badge.id = "sample-" + name + "-expect";
    text.append(badge);
    button.setAttribute("aria-describedby", explanation.id + " " + badge.id);
  }
  button.addEventListener("click", () => page.check(sampleUrl(name)));
  item.append(button, text);
  byId("sample-list").append(item);
}
renderLegend(byId("result-legend"));
renderLegend(byId("glossary-legend"));

const checkControls = [input, checkButton, byId("show-samples"), byId("try-demo"),
  ...byId("sample-list").querySelectorAll("button")];

function titleOf(finding) {
  if (finding.id === "private-field-request") {
    return "Asks for a private field without a grant: " + finding.evidence.fields.join(", ");
  }
  if (finding.id === "new-outbound-origin") return "New outbound origin: " + finding.evidence.origin;
  if (finding.id === "peer-router") return "Declares a different model router";
  return finding.title;
}

function renderReasons(findings) {
  reasons.replaceChildren();
  for (const finding of findings.filter(({ severity }) => severity !== "pass")) {
    const row = element("li");
    const details = element("details", "finding");
    const summary = element("summary");
    const body = element("span", "reason-body");
    body.append(element("span", "reason-title", titleOf(finding)));
    if (finding.severity === "info") {
      const description = finding.id === "peer-router" ? "The caller's router takes precedence." : finding.detail;
      body.append(element("span", "reason-info", description));
    }
    summary.append(severityMark(finding.severity), body);
    const evidence = element("div", "evidence");
    evidence.append(element("p", "", finding.detail));
    const entries = Object.entries(finding.evidence);
    if (entries.length) {
      const fields = element("dl");
      for (const [key, value] of entries) {
        const readable = Array.isArray(value) ? value.join(key === "cycle" ? " → " : ", ") : value ?? "Unavailable";
        fields.append(element("dt", "", evidenceLabels[key] ?? key), element("dd", "", readable));
      }
      evidence.append(fields);
    }
    details.append(summary, evidence);
    row.append(details);
    reasons.append(row);
  }

  const passed = findings.filter(({ severity }) => severity === "pass").map(({ id, title }) =>
    id === "network-validation" ? "valid graph" : title);
  if (passed.length) {
    const row = element("li");
    const summary = element("p", "passed-checks");
    summary.append(shape("Pass"), element("strong", "", "Passed: " + passed.join(", ")));
    row.append(summary);
    reasons.append(row);
  }
}

function renderChanges({ changes, fingerprint, findings }, demo) {
  // A saved block is compared too, so do not call that version pinned.
  const saved = findings.some(({ id }) => id === "locally-blocked") ? "Blocked" : "Pinned";
  const hashes = byId("hashes");
  const list = byId("change-list");
  const note = byId("change-note");
  hashes.replaceChildren();
  list.replaceChildren();
  note.hidden = true;
  list.hidden = true;
  hashes.hidden = !changes;
  byId("no-pin").hidden = !!changes || !fingerprint;
  byId("demo-note").hidden = !demo;
  if (!changes) {
    if (!fingerprint) {
      note.textContent = "The public files could not be read. A fingerprint is required to save a decision.";
      note.hidden = false;
    }
    return;
  }

  const { before, after } = changes.fingerprint;
  for (const [hash, word, label] of [[before, saved, saved + " fingerprint"], [after, "Now", "Current fingerprint"]]) {
    if (hashes.childNodes.length) {
      const arrow = element("span", "hash-arrow", "→");
      arrow.setAttribute("aria-hidden", "true");
      hashes.append(arrow);
    }
    const group = element("span", "hash");
    const code = element("code", "", shortHash(hash));
    code.title = label + ": " + hash;
    group.append(element("span", "hash-word", word), code);
    hashes.append(group);
  }

  function changeRow(sign, kind, text, location) {
    const row = element("li");
    const sentence = element("span", "change-text");
    sentence.append(element("strong", "change-kind", kind + ": "), text);
    row.append(element("span", "change-sign", sign), sentence);
    if (location) row.title = location;
    list.append(row);
  }
  for (const { agent, added, removed } of changes.instructions) {
    for (const { line, text } of added) changeRow("+", "Added instruction", text, agent + ", line " + line);
    for (const { line, text } of removed) changeRow("−", "Removed instruction", text, agent + ", line " + line);
  }
  const origin = (url) => url.replace(/\/$/, "");
  for (const url of changes.destinations.added) changeRow("+", "New outbound origin", origin(url));
  for (const url of changes.destinations.removed) changeRow("−", "Removed outbound origin", origin(url));
  list.hidden = list.childElementCount === 0;
  if (list.hidden) {
    note.textContent = !changes.hasSnapshots ? "Only a fingerprint is available for the " + saved.toLowerCase() + " version."
      : changes.changed ? "The fingerprint changed in other published content."
      : saved === "Blocked" ? "This is the version you blocked. Clear the lock to compare again."
      : "No changes since the pinned version.";
    note.hidden = false;
  }
}

function renderActions(check) {
  actionArea.replaceChildren();
  for (const { id, label, style, disabled } of actionControls(check.result)) {
    const wrapper = element("div", "action" + (style === "text-button" ? " action-text" : ""));
    const button = element("button", style, label);
    const note = element("p", "action-note", actionNotes[id === "pin" && style === "text-button" ? "pin-anyway" : id]);
    note.id = "action-note-" + id;
    button.type = "button";
    button.dataset.action = id;
    button.setAttribute("aria-describedby", note.id);
    button.disabled = !!disabled;
    if (id === "review") {
      const details = [...reasons.querySelectorAll("details")];
      button.setAttribute("aria-controls", "reason-list");
      const reflectDetails = () => {
        const allOpen = details.every((item) => item.open);
        button.setAttribute("aria-expanded", String(allOpen));
        button.textContent = allOpen ? "Hide details" : label;
      };
      reflectDetails();
      for (const item of details) item.addEventListener("toggle", reflectDetails);
      button.addEventListener("click", () => {
        const open = button.getAttribute("aria-expanded") === "false";
        for (const item of details) item.open = open;
        reflectDetails();
        if (open) details[0]?.querySelector("summary").focus();
      });
    } else {
      if (disabled) button.title = "A version fingerprint is needed to save a decision.";
      button.addEventListener("click", async () => {
        const { peer, fingerprint } = check.result;
        const receipt = await page.savePeer({ url: peer.url, fingerprint }, id);
        if (!receipt.ok) notice("lock-status", receipt.reason, "error");
      });
    }
    wrapper.append(button, note);
    actionArea.append(wrapper);
  }
}

function showResult(check, demo) {
  const { result } = check;
  const state = result.verdict.toLowerCase();
  const title = byId("result-title");
  title.className = state;
  title.textContent = result.verdict;
  byId("result-shape").className = "shape " + state;
  const { name, agentCount } = result.peer;
  const count = agentCount === null ? "agent count unavailable" : agentCount + (agentCount === 1 ? " agent" : " agents");
  byId("peer-summary").textContent = name + " · " + count;
  renderReasons(result.findings);
  renderChanges(result, demo);
  renderActions(check);
  latestCheck = check;
  api.lastResult = result;
  byId("samples").hidden = true;
  for (const id of ["result", "changes", "decision-actions", "show-samples"]) byId(id).hidden = false;
}

async function runCheck(url, { demo = false } = {}) {
  input.value = url.trim();
  input.removeAttribute("aria-invalid");
  for (const control of checkControls) control.disabled = true;
  const previousActions = [...actionArea.querySelectorAll("button:not(:disabled)")];
  for (const action of previousActions) action.disabled = true;
  notice("lock-status");
  notice("check-status", "Checking public files…");
  const request = new AbortController();
  const timeout = setTimeout(() => request.abort(), 15000);
  try {
    if (demo) {
      const response = await browserGet((resource, options) => fetch(resource, { ...options, signal: request.signal }),
        new URL("./demo/tours-v1.json", import.meta.url));
      if (!response.ok) throw new Error("The saved tours demo could not be read.");
      await seedDemo(storage, input.value, await response.json());
    }
    const check = await inspectPublicPeer(input.value, {
      signal: request.signal, callerOrigin: location.origin, storage,
      onStorageError: () => notice("lock-status", "Could not read this browser's local peer lock.", "error"),
    });
    if (!check.ok) {
      input.setAttribute("aria-invalid", "true");
      notice("check-status", check.reason, "warning");
      return;
    }
    notice("check-status");
    showResult(check, demo);
    byId("result-title").focus();
  } catch (error) {
    if (demo) {
      notice("check-status", "Could not start the update demo. Check that the demo pin and browser storage are available.", "error");
    } else {
      input.setAttribute("aria-invalid", "true");
      notice("check-status", input.value ? error.message : "Enter a peer network URL or choose a sample.", "warning");
    }
  } finally {
    clearTimeout(timeout);
    for (const control of checkControls) control.disabled = false;
    for (const action of previousActions) action.disabled = false;
    if (input.hasAttribute("aria-invalid")) input.focus();
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  page.check(input.value);
});
input.addEventListener("input", () => {
  if (input.hasAttribute("aria-invalid")) notice("check-status");
  input.removeAttribute("aria-invalid");
});
byId("try-demo").addEventListener("click", () => page.check(sampleUrl("tours"), { demo: true }));
byId("show-samples").addEventListener("click", () => {
  for (const id of ["result", "changes", "decision-actions", "show-samples"]) byId(id).hidden = true;
  byId("samples").hidden = false;
  notice("check-status");
  byId("sample-list").querySelector("button").focus();
});

function lockState() {
  const current = storage.getItem(lockKey);
  if (current !== lastSaved) {
    lockVersion++;
    lastSaved = current;
  }
  return { version: lockVersion, peers: JSON.parse(exportLock({ getItem: () => current })).peers };
}

const failure = (reason, field) => ({ ok: false, reason, ...(field ? { field } : {}) });

export const page = {
  check: runCheck,

  async checkPeer({ url }, signal) {
    const check = await inspectPublicPeer(url, { callerOrigin: location.origin, storage, signal });
    return check.ok ? { ok: true, ...actionReport(check.result) } : check;
  },

  readResult() {
    let lock;
    try {
      const { version, peers } = lockState();
      lock = { version, count: Object.keys(peers).length };
    } catch {
      lock = { reason: "Could not read this browser's local peer lock." };
    }
    return {
      result: latestCheck ? actionReport(structuredClone(latestCheck.result)) : null,
      lock,
      page: {
        url: new URL("./", import.meta.url).href,
        checkPrivacy: byId("check-privacy").textContent,
        assistantPrivacy: byId("assistant-privacy").textContent,
        samples: Object.fromEntries(samples.map(({ name }) => [name, sampleUrl(name)])),
      },
    };
  },

  async savePeer({ url, fingerprint }, kind, confirm, signal) {
    const input = validatePeerUrl(url);
    if (!input.ok) return input;
    if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      return failure("Use the full fingerprint from a completed check.", "fingerprint");
    }
    let before;
    try {
      before = lockState();
    } catch {
      return failure("Could not read this browser's local peer lock.");
    }
    const check = latestCheck?.result.peer.url === input.url && latestCheck.result.fingerprint === fingerprint
      ? latestCheck
      : await inspectPublicPeer(input.url, { callerOrigin: location.origin, storage, signal });
    if (check.ok === false) return check;
    const { result } = check;
    if (!result.fingerprint || result.fingerprint !== fingerprint) return failure("The checked version no longer matches. Check the peer again.", "fingerprint");
    if (kind === "pin" && (result.verdict === "Block" || before.peers[input.url]?.verdict === "Block")) {
      return failure("A blocked version cannot be pinned. Review the findings or clear the local block and check again.");
    }
    if (confirm && !await confirm(result)) {
      return { ok: false, cancelled: true, reason: "The visitor kept the current lock." };
    }
    const blocking = kind === "block";
    try {
      if (signal?.aborted || lockState().version !== before.version) {
        return failure("The request or the local lock changed. Check the peer again.");
      }
      saveDecision(storage, check, blocking ? "Block" : result.verdict);
    } catch {
      return failure("Could not write to this browser's local peer lock.");
    }
    const message = blocking
      ? "Blocked in this browser only. The decision is saved in your local peer lock."
      : "Pinned in this browser only. The next check compares against " + shortHash(fingerprint) + ".";
    if (blocking && latestCheck?.result.peer.url === input.url) {
      const pinButton = actionArea.querySelector('[data-action="pin"]');
      if (pinButton) pinButton.disabled = true;
    }
    notice("lock-status", message, "success");
    return { ok: true, url: input.url, fingerprint, verdict: blocking ? "Block" : result.verdict };
  },

  exportLock() {
    let contents;
    try {
      contents = exportLock(storage);
    } catch {
      return failure("Could not export this browser's local peer lock.");
    }
    const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
    const link = element("a");
    link.href = url;
    link.download = "peers.lock.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notice("lock-status", "Exported peers.lock.json.", "success");
    return { ok: true, filename: link.download };
  },

  reviewClearLock({ expectedVersion }) {
    try {
      const { version, peers } = lockState();
      if (version !== expectedVersion) return failure("The local lock changed. Read its current version and try again.");
      const count = Object.keys(peers).length;
      if (!count) return failure("The local peer lock is empty.");
      return { ok: true, count };
    } catch {
      return failure("Could not read this browser's local peer lock.");
    }
  },

  clearLock(args) {
    const review = page.reviewClearLock(args);
    if (!review.ok) return review;
    try {
      clearLock(storage);
    } catch {
      return failure("Could not clear this browser's local peer lock.");
    }
    notice("lock-status", "Cleared this browser's local peer lock.", "success");
    return { ok: true, count: review.count };
  },
};

byId("export-lock").addEventListener("click", () => {
  const receipt = page.exportLock();
  if (!receipt.ok) notice("lock-status", receipt.reason, "error");
});
byId("clear-lock").addEventListener("click", () => {
  const args = { expectedVersion: page.readResult().lock.version };
  const check = page.reviewClearLock(args);
  if (!check.ok) {
    notice("lock-status", check.reason, "error");
    return;
  }
  if (globalThis.confirm("Clear the local peer lock? This removes all " + check.count + " saved decisions and cannot be undone.")) {
    const receipt = page.clearLock(args);
    if (!receipt.ok) notice("lock-status", receipt.reason, "error");
  }
});
byId("copy-snippet").addEventListener("click", async () => {
  const snippet = byId("snippet");
  try {
    await navigator.clipboard.writeText(snippet.textContent);
    notice("copy-status", "Copied.", "success");
  } catch {
    const range = document.createRange();
    range.selectNodeContents(snippet);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    notice("copy-status", "Copy the selected text with your keyboard or browser menu.", "warning");
  }
});
