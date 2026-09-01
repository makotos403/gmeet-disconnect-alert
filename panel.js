/**
 * panel.js — the standalone monitor window.
 *
 * Talks to the Meet tab's content.js:
 *   - pulls the roster every POLL_MS (chrome.tabs.sendMessage GET_STATE)
 *   - receives real-time join/leave/self-trouble pushes (chrome.runtime.onMessage)
 * and reconciles that against the "expected participants" list.
 */

const POLL_MS = 3000;
// consecutive polls a participant must be gone from the DOM before we alarm.
// Meet re-renders a tile/row on reaction / mute / speaking changes, so a
// 1-poll gap is normal noise. Meet's own "退出しました" announcement bypasses
// this and alarms immediately (a reaction never produces that announcement).
const MISS_THRESHOLD = 3;
// consecutive polls a NEW participant id must be present before we auto-enroll
// them into the watch list (auto mode only). Guards against transient junk.
const JOIN_THRESHOLD = 2;

// strip parenthetical status + whitespace so name comparison is stable
const normName = (s) =>
  (s || "").replace(/[（(][^（()]*[)）]/g, "").replace(/\s+/g, "").trim();

const els = {
  self: document.getElementById("self-status"),
  countBar: document.getElementById("count-bar"),
  countLegend: document.getElementById("count-legend"),
  expected: document.getElementById("expected-list"),
  start: document.getElementById("btn-start"),
  stop: document.getElementById("btn-stop"),
  absent: document.getElementById("absent-list"),
  online: document.getElementById("online-list"),
  log: document.getElementById("status-log"),
  diag: document.getElementById("diag"),
  btnDiag: document.getElementById("btn-diag"),
  btnCopyDiag: document.getElementById("btn-copy-diag"),
};

let meetTabId = null;
let isMonitoring = false;
let mode = "manual";
let timer = null;
let idleTimer = null;
// each expected participant: { key, name }
//   auto mode  -> key = Meet's data-participant-id (stable, reaction-safe)
//   manual mode -> key = normName(typed line)
let expectedList = [];
let missCount = new Map(); // key -> consecutive misses
let absent = new Set(); // keys currently alarming
let joinSeen = new Map(); // new participant id -> consecutive polls seen (auto-enroll)

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------
function log(msg, cls = "") {
  const d = document.createElement("div");
  if (cls) d.className = cls;
  const now = new Date().toLocaleTimeString("ja-JP", { hour12: false });
  d.textContent = `[${now}] `;
  d.insertAdjacentHTML("beforeend", msg);
  els.log.prepend(d);
  while (els.log.children.length > 200) els.log.lastChild.remove();
}

// short beep so a drop is noticed even when this window is in the background
let audioCtx = null;
function beep(kind) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.frequency.value = kind === "recover" ? 880 : 440;
    gain.gain.value = 0.08;
    osc.start();
    osc.stop(audioCtx.currentTime + 0.18);
  } catch (_) {
    /* autoplay blocked until first interaction */
  }
}

let titleFlash = null;
function flashTitle(text) {
  clearInterval(titleFlash);
  let on = false;
  titleFlash = setInterval(() => {
    document.title = on ? "切断アラート for Google Meet" : text;
    on = !on;
  }, 800);
  setTimeout(() => {
    clearInterval(titleFlash);
    document.title = "切断アラート for Google Meet";
  }, 15000);
}

// ---------------------------------------------------------------------------
// count bar:  切断 / 接続 / 総数
// ---------------------------------------------------------------------------
function setCountMonitoring(down, up, total) {
  els.countBar.className = "";
  els.countBar.innerHTML =
    `<span class="down">${down}</span><span class="sep">/</span>` +
    `<span class="up">${up}</span><span class="sep">/</span>` +
    `<span class="total">${total}</span>`;
  els.countLegend.classList.remove("hidden");
}

function setCountIdle(n) {
  els.countBar.className = "idle";
  els.countBar.textContent = n == null ? "接続なし" : `現在 ${n} 名`;
  els.countLegend.classList.add("hidden");
}

function startIdlePoll() {
  stopIdlePoll();
  idleTimer = setInterval(refreshIdleCount, 4000);
  refreshIdleCount();
}
function stopIdlePoll() {
  clearInterval(idleTimer);
  idleTimer = null;
}
async function refreshIdleCount() {
  if (isMonitoring) return;
  if (meetTabId == null) meetTabId = await findMeetTab();
  const st = await askMeet("GET_STATE");
  if (!st) {
    meetTabId = null; // tab closed/reloaded — re-find next time
    setCountIdle(null);
    return;
  }
  setCountIdle(st.count != null ? st.count : st.names.length);
}

// ---------------------------------------------------------------------------
// messaging
// ---------------------------------------------------------------------------
async function findMeetTab() {
  const tabs = await chrome.tabs.query({ url: "https://meet.google.com/*" });
  if (!tabs.length) return null;
  // prefer an audible / active tab (the real meeting) over lobby tabs
  const active = tabs.find((t) => t.active) || tabs.find((t) => t.audible) || tabs[0];
  return active.id;
}

function askMeet(action) {
  return new Promise((resolve) => {
    if (meetTabId == null) return resolve(null);
    chrome.tabs.sendMessage(meetTabId, { action }, (res) => {
      if (chrome.runtime.lastError) return resolve(null);
      resolve(res);
    });
  });
}

// ---------------------------------------------------------------------------
// monitoring loop
// ---------------------------------------------------------------------------
async function startMonitoring() {
  if (isMonitoring) return;

  meetTabId = await findMeetTab();
  if (meetTabId == null) {
    log('<span class="err">エラー: Google Meet のタブが見つかりません。</span>');
    return;
  }

  const st = await askMeet("GET_STATE");
  if (!st) {
    log('<span class="err">エラー: Meet タブと通信できません。タブを再読み込みしてください。</span>');
    return;
  }

  const typed = els.expected.value.split("\n").map((s) => s.trim()).filter(Boolean);

  if (typed.length === 0) {
    // empty textarea -> auto-register whoever is here now, keyed by participant id
    mode = "auto";
    const roster = (st.roster || []).filter((r) => r.id && r.name);
    if (roster.length === 0) {
      log('<span class="warn">警告: 参加者を自動検出できませんでした。Meet で「全員を表示」を開くか、診断情報を確認してください。</span>');
      return;
    }
    expectedList = roster.map((r) => ({ key: r.id, name: r.name }));
    els.expected.value = roster.map((r) => r.name).join("\n");
  } else {
    // typed list -> monitor exactly that, keyed by normalised name
    mode = "manual";
    expectedList = typed.map((n) => ({ key: normName(n), name: n }));
  }

  isMonitoring = true;
  stopIdlePoll();
  missCount.clear();
  absent.clear();
  joinSeen.clear();
  els.start.disabled = true;
  els.stop.style.display = "block";
  log(`<span class="ok">監視開始（${mode === "auto" ? "自動登録" : "入力リスト"} / ${expectedList.length}名）</span>`);

  tick(st); // run once immediately with the state we already have
  timer = setInterval(() => tick(), POLL_MS);
}

function stopMonitoring() {
  isMonitoring = false;
  clearInterval(timer);
  timer = null;
  els.start.disabled = false;
  els.stop.style.display = "none";
  log("監視停止");
  startIdlePoll();
}

async function tick(prefetched) {
  const st = prefetched || (await askMeet("GET_STATE"));
  if (!st) {
    els.self.textContent = "自分の接続: Meet タブと通信不可";
    els.self.classList.add("trouble");
    return; // keep the last count on screen; self-status shows the problem
  }

  // self connection banner
  if (st.selfTrouble) {
    els.self.textContent = "⚠ 自分の接続が不安定 / 再接続中";
    els.self.classList.add("trouble");
  } else {
    els.self.textContent = `自分の接続: 正常（検出方式: ${st.source || "?"}）`;
    els.self.classList.remove("trouble");
  }

  const roster = st.roster || [];
  const presentById = new Set(roster.map((r) => r.id).filter(Boolean));
  const presentNames = new Set((st.names || []).map(normName));
  // ids already owned by a watched entry — so name-fallback can't steal them
  const claimedIds = new Set(expectedList.map((e) => e.key));

  for (const entry of expectedList) {
    let here;
    if (mode === "auto") {
      here = presentById.has(entry.key);
      if (!here) {
        // id rotated (brief reconnect / device switch): re-bind to the new id
        // of the one unclaimed participant with the same name.
        const target = normName(entry.name);
        const cand = roster.filter(
          (r) => r.id && !claimedIds.has(r.id) && normName(r.name) === target
        );
        if (cand.length === 1) {
          const oldKey = entry.key;
          entry.key = cand[0].id;
          claimedIds.delete(oldKey);
          claimedIds.add(entry.key);
          missCount.delete(oldKey);
          if (absent.delete(oldKey)) absent.add(entry.key); // carry over alarm state
          here = true;
          log(`<span class="warn">↻ ${escapeHtml(entry.name)} の接続IDが更新（再接続）</span>`, "warn");
        }
      }
    } else {
      here = presentNames.has(entry.key);
    }

    if (here) {
      missCount.set(entry.key, 0);
      if (absent.has(entry.key)) {
        absent.delete(entry.key);
        log(`<span class="ok">✅ 復帰: ${escapeHtml(entry.name)}</span>`, "ok");
        beep("recover");
      }
    } else {
      const n = (missCount.get(entry.key) || 0) + 1;
      missCount.set(entry.key, n);
      if (n === MISS_THRESHOLD && !absent.has(entry.key)) {
        absent.add(entry.key);
        log(`<span class="err">🔴 切断/退出: ${escapeHtml(entry.name)}</span>`, "err");
        beep("drop");
        flashTitle(`🔴 ${entry.name} 切断`);
      }
    }
  }

  // auto-enroll latecomers (auto mode only): a NEW id present for a few polls
  // in a row is treated as someone who joined after monitoring started.
  if (mode === "auto") {
    const watchedIds = new Set(expectedList.map((e) => e.key));
    for (const r of roster) {
      if (!r.id || !r.name || watchedIds.has(r.id)) continue;
      const seen = (joinSeen.get(r.id) || 0) + 1;
      joinSeen.set(r.id, seen);
      if (seen >= JOIN_THRESHOLD) {
        expectedList.push({ key: r.id, name: r.name });
        missCount.set(r.id, 0);
        joinSeen.delete(r.id);
        log(`<span class="ok">➕ 監視に追加: ${escapeHtml(r.name)}（後から参加）</span>`, "ok");
      }
    }
    // forget ids that vanished again before being enrolled
    for (const id of [...joinSeen.keys()]) if (!presentById.has(id)) joinSeen.delete(id);
  }

  updateMonitorCounts();

  // extra participants present but not on the watch list (after any re-bind)
  const extras =
    mode === "auto"
      ? roster
          .filter((r) => r.id && !expectedList.some((e) => e.key === r.id))
          .map((r) => r.name)
      : (st.names || []).filter((nm) => !expectedList.some((e) => e.key === normName(nm)));

  const onlineNames = expectedList
    .filter((e) => !absent.has(e.key) && (mode === "auto" ? presentById.has(e.key) : presentNames.has(e.key)))
    .map((e) => e.name);
  let html = onlineNames.map((n) => `<span class="pill">${escapeHtml(n)}</span>`).join("");
  if (extras.length) {
    html += '<div class="mini">リスト外: ' + extras.map((n) => escapeHtml(n)).join(", ") + "</div>";
  }
  els.online.innerHTML = html || "(なし)";
}

// count bar + absent list — safe to call from tick() or from an announcement
function updateMonitorCounts() {
  const total = expectedList.length;
  const down = absent.size;
  setCountMonitoring(down, total - down, total);
  const absentNames = expectedList.filter((e) => absent.has(e.key)).map((e) => e.name);
  els.absent.innerHTML = absentNames.length
    ? absentNames.map((n) => `<span class="pill">${escapeHtml(n)}</span>`).join("")
    : "(なし)";
}

// find the watched participant an announcement ("X さんが退出しました") refers to
function matchExpected(announcedName) {
  const k = normName(announcedName);
  if (!k) return null;
  return expectedList.find((e) => normName(e.name) === k) || null;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------------------------------------------------------------------
// real-time pushes from content.js
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== "MEET_EVENT") return;
  switch (msg.kind) {
    case "leave": {
      log(`<span class="warn">↩ Meet通知: ${escapeHtml(msg.name || "?")} が退出</span>`, "warn");
      const e = isMonitoring && matchExpected(msg.name);
      if (e && !absent.has(e.key)) {
        // Meet's own announcement is authoritative — alarm now, no debounce
        absent.add(e.key);
        missCount.set(e.key, MISS_THRESHOLD);
        log(`<span class="err">🔴 切断/退出: ${escapeHtml(e.name)}</span>`, "err");
        beep("drop");
        flashTitle(`🔴 ${e.name} 切断`);
        updateMonitorCounts();
      }
      break;
    }
    case "join": {
      log(`<span class="ok">→ Meet通知: ${escapeHtml(msg.name || "?")} が参加</span>`, "ok");
      const e = isMonitoring && matchExpected(msg.name);
      if (e && absent.has(e.key)) {
        absent.delete(e.key);
        missCount.set(e.key, 0);
        log(`<span class="ok">✅ 復帰: ${escapeHtml(e.name)}</span>`, "ok");
        beep("recover");
        updateMonitorCounts();
      }
      break;
    }
    case "self-trouble":
      log('<span class="err">⚠ 自分の接続が不安定になりました</span>', "err");
      beep("drop");
      flashTitle("⚠ 自分の接続不安定");
      break;
    case "self-recover":
      log('<span class="ok">✅ 自分の接続が回復しました</span>', "ok");
      beep("recover");
      break;
  }
});

// ---------------------------------------------------------------------------
// diagnostics
// ---------------------------------------------------------------------------
async function runDiagnostics() {
  meetTabId = await findMeetTab();
  if (meetTabId == null) {
    els.diag.value = "Google Meet のタブが見つかりません。";
    return;
  }
  const res = await askMeet("GET_DIAGNOSTICS");
  els.diag.value = res ? res.text : "Meet タブと通信できませんでした（タブを再読み込みしてください）。";
}

// ---------------------------------------------------------------------------
// wiring
// ---------------------------------------------------------------------------
els.start.addEventListener("click", () => startMonitoring());
els.stop.addEventListener("click", stopMonitoring);
els.btnDiag.addEventListener("click", runDiagnostics);
els.btnCopyDiag.addEventListener("click", async () => {
  els.diag.select();
  try {
    await navigator.clipboard.writeText(els.diag.value);
    els.btnCopyDiag.textContent = "コピーしました";
    setTimeout(() => (els.btnCopyDiag.textContent = "コピー"), 1500);
  } catch (_) {
    document.execCommand("copy");
  }
});

// initial self-status probe
(async () => {
  meetTabId = await findMeetTab();
  if (meetTabId == null) {
    els.self.textContent = "Google Meet のタブが見つかりません";
    els.self.classList.add("trouble");
    return;
  }
  const st = await askMeet("GET_STATE");
  if (st) {
    els.self.textContent = `Meet 接続 OK（検出: ${st.source}、${st.names.length}名）`;
  } else {
    els.self.textContent = "Meet タブと通信不可 — タブを再読み込みしてください";
    els.self.classList.add("trouble");
  }
})();

// keep the participant count live even before monitoring starts
startIdlePoll();
