/**
 * content.js — runs inside every meet.google.com page.
 *
 * Responsibilities:
 *  1. Enumerate the CURRENT participants (best-effort, multiple strategies)
 *     because Google Meet obfuscates its class names and virtualizes the list.
 *  2. Watch Meet's own aria-live announcements ("X さんが退出しました" / "X joined"
 *     / "再接続しています" ...) and push them to the monitor window in real time.
 *  3. Answer GET_STATE / GET_DIAGNOSTICS requests from panel.js.
 *
 * The monitor window (panel.html) lives in a separate popup window, so it talks
 * to us via chrome.tabs.sendMessage(); we push events back with
 * chrome.runtime.sendMessage().
 */

(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Text patterns for Meet's screen-reader announcements (JA + EN).
  // These strings are user-facing and far more stable than CSS class names.
  // ---------------------------------------------------------------------------
  const LEAVE_RE =
    /(.+?)\s*(さんが(退出|退席|離脱)しました|has left the (call|meeting)|left the (call|meeting))/;
  const JOIN_RE = /(.+?)\s*(さんが参加しました|さんが参加しています|has joined|joined the (call|meeting))/;

  // Announcements in the aria-live region (broad — that region is about "me").
  const SELF_TROUBLE_RE =
    /(再接続しています|ネットワーク接続が失われました|通話に接続できません|接続が不安定です|Reconnecting|lost your network connection|network connection was lost|trying to reconnect|You(?:'re| are) offline)/i;
  const SELF_RECOVER_RE =
    /(接続が回復しました|オンラインに戻りました|再接続しました|通話に再接続しました|back online|reconnected to the (call|meeting)|connection restored)/i;

  // Stricter set for the whole-body fallback scan, to avoid matching a
  // per-participant "接続が不安定です" label in the roster.
  const SELF_BANNER_RE =
    /(再接続しています|ネットワーク接続が失われました|通話に接続できません|Reconnecting…|lost your network connection|Trying to reconnect)/i;

  const SYSTEM_WORDS = [
    "参加者", "チャット", "画面共有", "詳細", "通話を終了", "ミュート",
    "カメラ", "マイク", "固定", "全員", "ホスト", "プレゼン", "録画",
    "字幕", "挙手", "リアクション", "追尾", "フレーミング", "その他の操作",
    "背景", "エフェクト", "適用", "ビジュアル", "外観", "レイアウト",
    "スポットライト", "全画面", "ウィンドウ", "ピクチャー", "設定",
    "招待", "ユーザーを追加", "情報", "ロック", "アクティビティ",
    "You", "Host", "Present", "captions", "raise hand", "more options",
    "pin", "mute", "camera", "microphone", "background", "effect",
    "apply", "visual", "appearance", "layout", "spotlight", "settings",
    "背景とエフェクト", "オプション",
  ];

  // Exact UI phrases that slip through the substring filter.
  const NAME_BLOCKLIST = new Set([
    "背景とエフェクト", "背景とエフェクトを適用", "ビジュアル エフェクトを適用",
    "他のユーザーに表示されます", "あなた", "自分", "接続が不安定です",
    "Background and effects", "Apply visual effects", "Reconnecting", "通話から削除", "再フレーム",
  ]);

  const state = {
    participants: new Map(), // name -> { firstSeen, lastSeen }
    lastSource: "none",
    selfTrouble: false,
    lastAnnouncement: "",
  };

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  // Normalise a display string into a stable name:
  //  - drop parenthetical status ("（発言中）", "(👍)", "（あなた）", "(You)")
  //  - drop trailing status phrases Meet appends to aria-labels
  const clean = (s) =>
    (s || "")
      .replace(/\s+/g, " ")
      .replace(/[（(][^（()]*[)）]/g, " ")
      .replace(
        /[,、]?\s*(発言中|ミュート(中|になっています|しています)?|画面を共有(中|しています)|プレゼンテーション中|リアクション\S*|手を挙げています)\s*$/,
        ""
      )
      .trim();

  function looksLikeName(text) {
    if (!text) return false;
    const t = text.trim();
    if (t.length < 2 || t.length > 40) return false;
    if (/^\d+$/.test(t)) return false; // pure number (e.g. participant count)
    if (NAME_BLOCKLIST.has(t)) return false;
    if (SYSTEM_WORDS.some((w) => t.toLowerCase().includes(w.toLowerCase()))) return false;
    // Real names rarely contain these — UI strings and sentences do.
    if (/[、。：:｜|/／•·…]|さん$|してください|できます|されます/.test(t)) return false;
    return true;
  }

  /**
   * Strategy A — the People panel / roster.
   * Meet marks each row with data-participant-id. The visible name is usually
   * the first non-system text node inside that row. Works only while the
   * "People" side panel is open, and only for rows currently rendered.
   */
  function fromPeoplePanel() {
    const names = new Set();
    document.querySelectorAll("[data-participant-id]").forEach((row) => {
      // Skip main-stage video tiles: roster rows are short, tiles contain <video>.
      if (row.querySelector("video")) return;
      const candidates = [];
      row.querySelectorAll("span, div").forEach((el) => {
        if (el.children.length === 0) {
          const txt = clean(el.textContent);
          if (looksLikeName(txt)) candidates.push(txt);
        }
      });
      if (candidates.length) names.add(candidates[0]);
    });
    return [...names];
  }

  /**
   * Strategy B — video tiles on the main stage.
   * Each tile has data-participant-id and a name label. `[data-self-name]`
   * marks the local user's tile; other tiles expose the name as plain text
   * or via aria-label.
   */
  function fromVideoTiles() {
    const names = new Set();
    document.querySelectorAll("[data-participant-id]").forEach((tile) => {
      // Only trust tiles that actually render a participant (video or avatar);
      // the self-preview / settings panels also carry data-participant-id.
      const isRealTile =
        tile.querySelector("video") || tile.querySelector('img[src*="googleusercontent"]');
      if (!isRealTile) return;

      // 1) local user's own tile
      const self = tile.querySelector("[data-self-name]");
      if (self && looksLikeName(clean(self.textContent))) {
        names.add(clean(self.textContent));
        return;
      }
      // 2) aria-label like "Name" or "Name (発言中)"
      const labelled = tile.querySelector("[aria-label]");
      if (labelled) {
        const lbl = clean(labelled.getAttribute("aria-label")).split("(")[0].trim();
        if (looksLikeName(lbl)) {
          names.add(lbl);
          return;
        }
      }
      // 3) fallback: shortest leaf text that looks like a name
      const leaves = [];
      tile.querySelectorAll("div, span").forEach((el) => {
        if (el.children.length === 0) {
          const txt = clean(el.textContent);
          if (looksLikeName(txt)) leaves.push(txt);
        }
      });
      leaves.sort((a, b) => a.length - b.length);
      if (leaves[0]) names.add(leaves[0]);
    });
    return [...names];
  }

  /** Strategy C — any element that self-identifies as a name holder. */
  function fromSelfNameAttr() {
    const names = new Set();
    document.querySelectorAll("[data-self-name]").forEach((el) => {
      const txt = clean(el.textContent) || clean(el.getAttribute("data-self-name"));
      if (looksLikeName(txt)) names.add(txt);
    });
    return [...names];
  }

  /** Read the participant-count badge, if present. */
  function participantCount() {
    let count = null;
    document.querySelectorAll('[aria-label], [data-tooltip]').forEach((el) => {
      const label = (el.getAttribute("aria-label") || el.getAttribute("data-tooltip") || "");
      if (/参加者|participant|people/i.test(label)) {
        const m = label.match(/\d+/);
        if (m) count = Math.max(count ?? 0, parseInt(m[0], 10));
      }
    });
    return count;
  }

  /** Merge every strategy into one plain name list (used by diagnostics). */
  function scanParticipants() {
    const merged = new Set();
    let source = [];
    const a = fromPeoplePanel();
    if (a.length) { a.forEach((n) => merged.add(n)); source.push("panel"); }
    const b = fromVideoTiles();
    if (b.length) { b.forEach((n) => merged.add(n)); source.push("tiles"); }
    const c = fromSelfNameAttr();
    if (c.length) { c.forEach((n) => merged.add(n)); source.push("selfname"); }
    state.lastSource = source.join("+") || "none";
    return [...merged];
  }

  /** Best-effort name for one [data-participant-id] container. */
  function bestNameIn(el) {
    const selfEl = el.querySelector("[data-self-name]");
    if (selfEl) {
      const t = clean(selfEl.textContent) || clean(selfEl.getAttribute("data-self-name"));
      if (looksLikeName(t)) return t;
    }
    const labels = [];
    if (el.getAttribute("aria-label")) labels.push(el.getAttribute("aria-label"));
    el.querySelectorAll("[aria-label]").forEach((n) => labels.push(n.getAttribute("aria-label")));
    for (const raw of labels) {
      const t = clean(raw);
      if (looksLikeName(t)) return t;
    }
    const leaves = [];
    el.querySelectorAll("span, div").forEach((n) => {
      if (n.children.length === 0) {
        const t = clean(n.textContent);
        if (looksLikeName(t)) leaves.push(t);
      }
    });
    leaves.sort((a, b) => a.length - b.length);
    return leaves[0] || null;
  }

  /**
   * Identity-keyed roster: [{ id, name }] deduped by Meet's stable
   * data-participant-id. A participant usually has several elements with the
   * same id (video tile + roster row) — that is fine, we keep the first name
   * that resolves. Keying on the id (not the name string) means a momentary
   * re-render during a reaction / mute / speaking change does NOT look like the
   * person left, as long as *some* element with their id survives the frame.
   */
  function scanRoster() {
    const byId = new Map();
    const sources = new Set();
    document.querySelectorAll("[data-participant-id]").forEach((el) => {
      const id = (el.getAttribute("data-participant-id") || "").trim();
      if (!id) return;
      const name = bestNameIn(el);
      if (!name) return;
      sources.add(el.querySelector("video") ? "tiles" : "panel");
      if (!byId.has(id)) byId.set(id, name);
    });
    state.lastSource = [...sources].join("+") || "none";
    return [...byId.entries()].map(([id, name]) => ({ id, name }));
  }

  // ---------------------------------------------------------------------------
  // aria-live announcement watcher
  // ---------------------------------------------------------------------------
  function handleAnnouncement(text) {
    const t = clean(text);
    if (!t || t === state.lastAnnouncement) return;
    state.lastAnnouncement = t;

    let leave = t.match(LEAVE_RE);
    let join = t.match(JOIN_RE);
    if (leave) {
      push({ type: "MEET_EVENT", kind: "leave", name: clean(leave[1]), raw: t });
    } else if (join) {
      push({ type: "MEET_EVENT", kind: "join", name: clean(join[1]), raw: t });
    } else if (SELF_TROUBLE_RE.test(t) && !state.selfTrouble) {
      state.selfTrouble = true;
      push({ type: "MEET_EVENT", kind: "self-trouble", raw: t });
    } else if (SELF_RECOVER_RE.test(t) && state.selfTrouble) {
      state.selfTrouble = false;
      push({ type: "MEET_EVENT", kind: "self-recover", raw: t });
    }
  }

  function watchAriaLive() {
    const obs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const node = m.target.nodeType === 3 ? m.target.parentElement : m.target;
        if (node) handleAnnouncement(node.textContent);
        m.addedNodes.forEach((n) => handleAnnouncement(n.textContent));
      }
    });
    const attach = () => {
      document
        .querySelectorAll('[aria-live="polite"], [aria-live="assertive"], [role="status"], [role="alert"]')
        .forEach((el) => obs.observe(el, { childList: true, characterData: true, subtree: true }));
    };
    attach();
    // Meet swaps these regions in and out; re-attach periodically.
    setInterval(attach, 5000);
  }

  // Also poll body text for the self-connection banner, in case the aria-live
  // region is missed entirely (e.g. after our own tab froze and thawed).
  function watchSelfBanner() {
    setInterval(() => {
      const body = document.body ? document.body.innerText : "";
      const hit = SELF_BANNER_RE.test(body);
      if (hit && !state.selfTrouble) {
        state.selfTrouble = true;
        push({ type: "MEET_EVENT", kind: "self-trouble", raw: "(banner)" });
      } else if (!hit && state.selfTrouble) {
        state.selfTrouble = false;
        push({ type: "MEET_EVENT", kind: "self-recover", raw: "(banner cleared)" });
      }
    }, 3000);
  }

  function push(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (_) {
      /* monitor window not open */
    }
  }

  // ---------------------------------------------------------------------------
  // Diagnostics — dump what we actually see so selectors can be tuned.
  // ---------------------------------------------------------------------------
  function diagnostics() {
    const lines = [];
    lines.push("=== Google Meet DOM diagnostics ===");
    lines.push("url: " + location.href);
    lines.push("ua: " + navigator.userAgent);
    lines.push("");

    const pid = document.querySelectorAll("[data-participant-id]");
    lines.push(`[data-participant-id] elements: ${pid.length}`);
    pid.forEach((el, i) => {
      if (i >= 8) return;
      lines.push(
        `  #${i} tag=${el.tagName} hasVideo=${!!el.querySelector("video")} ` +
          `text="${clean(el.textContent).slice(0, 80)}"`
      );
    });
    lines.push("");

    lines.push(`[data-self-name] elements: ${document.querySelectorAll("[data-self-name]").length}`);
    document.querySelectorAll("[data-self-name]").forEach((el, i) => {
      if (i >= 5) return;
      lines.push(`  #${i} text="${clean(el.textContent)}" attr="${el.getAttribute("data-self-name")}"`);
    });
    lines.push("");

    const live = document.querySelectorAll('[aria-live], [role="status"], [role="alert"]');
    lines.push(`aria-live / status regions: ${live.length}`);
    live.forEach((el, i) => {
      if (i >= 10) return;
      lines.push(`  #${i} <${el.tagName} aria-live="${el.getAttribute("aria-live")}"> "${clean(el.textContent).slice(0, 120)}"`);
    });
    lines.push("");

    lines.push("--- strategy results ---");
    lines.push("fromPeoplePanel(): " + JSON.stringify(fromPeoplePanel()));
    lines.push("fromVideoTiles():  " + JSON.stringify(fromVideoTiles()));
    lines.push("fromSelfNameAttr():" + JSON.stringify(fromSelfNameAttr()));
    lines.push("participantCount():" + participantCount());
    lines.push("merged scan:       " + JSON.stringify(scanParticipants()));
    lines.push("scanRoster():      " + JSON.stringify(scanRoster()));
    return lines.join("\n");
  }

  // ---------------------------------------------------------------------------
  // Message API for panel.js
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (request.action === "GET_STATE") {
      const roster = scanRoster();
      sendResponse({
        roster, // [{ id, name }] — identity-keyed, reaction-safe
        names: roster.map((r) => r.name),
        count: participantCount(),
        source: state.lastSource,
        selfTrouble: state.selfTrouble,
      });
      return true;
    }
    if (request.action === "GET_DIAGNOSTICS") {
      sendResponse({ text: diagnostics() });
      return true;
    }
    if (request.action === "PING") {
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });

  // ---------------------------------------------------------------------------
  watchAriaLive();
  watchSelfBanner();
})();
