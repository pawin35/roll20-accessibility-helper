/**
 * Feature: hear the turn order in battle.
 *
 *   (automatic)   "Goblin's turn. Next: Brother Lorian." when the GM advances
 *   alt+I         read the whole turn order
 *   alt+shift+0   turn the automatic line on or off (features/notifications.js)
 *
 * The list comes from `page/turn-order-bridge.js`, already filtered the way
 * Roll20's own tracker filters it for a player (hidden GM-layer tokens, hidden
 * names). Everything here is wording and timing.
 *
 * Speaks only on "next turn" — Roll20 advances by moving entry 0 to the end, so
 * a rotation by one (either way, for "previous turn" too) is the signal. While
 * initiative is being rolled the list re-sorts after every roll and the top
 * changes many times; none of that is a rotation, so it stays silent. Nothing
 * is said while the GM is not showing the tracker, and opening or closing it is
 * silent too (both the player's choice).
 *
 * Your own turn gets a rising tone before the line. The line itself is polite,
 * never assertive: see "two live regions" in CLAUDE.md.
 *
 * Registered in both frames; the sheet half only forwards alt+I.
 */
(function () {
  "use strict";

  const { announce, primeAudio, remoteModal, debug } = window.Roll20A11y;

  const TOP_ORIGIN = "https://app.roll20.net";
  const SHEET_ORIGIN = "https://advanced-sheets.production.roll20preflight.net";
  const UNNAMED = "Unnamed creature";

  function isListKey(event) {
    return (
      event.altKey &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      event.code === "KeyI"
    );
  }

  // --- Pure wording (checked offline by check-turn-order.js) -------------

  /** True when `next` is `prev` rotated by one place, either direction. */
  function isAdvance(prev, next) {
    const n = next.length;
    if (n < 2 || !prev || prev.length !== n) return false;
    let forward = true;
    let back = true;
    for (let i = 0; i < n; i++) {
      if (next[i] !== prev[(i + 1) % n]) forward = false;
      if (next[i] !== prev[(i + n - 1) % n]) back = false;
    }
    return forward || back;
  }

  function nameOf(entry) {
    return entry.name || UNNAMED;
  }

  /** The line for a new turn, or "" when the creature acting is hidden from players. */
  function turnLine(order) {
    if (!order.length || !order[0].visible) return "";
    const shown = order.filter((entry) => entry.visible);
    const top = shown[0];
    let line;
    if (top.custom) line = nameOf(top) + ".";
    else if (top.mine) line = "Your turn, " + nameOf(top) + ".";
    else line = nameOf(top) + "'s turn.";
    const next = shown[1];
    if (next && next.key !== top.key) {
      line += next.mine && !top.mine ? " You're next." : " Next: " + nameOf(next) + ".";
    }
    return line;
  }

  /** "Turn order. Goblin, current. Brother Lorian, you. Lair action." */
  function listLine(order) {
    const shown = order.filter((entry) => entry.visible);
    if (!shown.length) return "The turn order is empty.";
    const parts = shown.map((entry, i) => {
      let part = nameOf(entry);
      if (i === 0) part += ", current";
      if (entry.mine) part += ", you";
      return part + ".";
    });
    return "Turn order. " + parts.join(" ");
  }

  // --- Sheet frame ------------------------------------------------------

  if (window.top !== window) {
    document.addEventListener(
      "keydown",
      (event) => {
        if (!isListKey(event)) return;
        event.preventDefault();
        try {
          window.parent.postMessage({ r20a11yTurnOrderKey: true }, TOP_ORIGIN);
        } catch (e) {
          /* parent unreachable; nothing else this frame can do */
        }
      },
      true
    );
    return;
  }

  // --- Top frame --------------------------------------------------------

  let state = null; // { open, order } from the bridge, or null before the first post

  /** A rising C-E-G, unlike every other tone the extension makes. */
  function yourTurnTone() {
    const audio = primeAudio();
    if (!audio || audio.state !== "running") return;
    try {
      const now = audio.currentTime;
      [523, 659, 784].forEach((freq, i) => {
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        const at = now + i * 0.11;
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(0.13, at + 0.01);
        gain.gain.linearRampToValueAtTime(0, at + 0.1);
        osc.connect(gain).connect(audio.destination);
        osc.start(at);
        osc.stop(at + 0.11);
      });
    } catch (e) {
      /* never let a missing tone stop the announcement */
    }
  }

  function announcementsOn() {
    const notifications = window.Roll20A11y.notifications;
    return !notifications || typeof notifications.isTurnAnnouncementsOn !== "function"
      ? true
      : notifications.isTurnAnnouncementsOn();
  }

  function onUpdate(next) {
    const prev = state;
    state = next;
    if (!prev || !next.open || !announcementsOn()) return;
    const keys = (s) => s.order.map((entry) => entry.key);
    if (!isAdvance(keys(prev), keys(next))) return;
    const line = turnLine(next.order);
    if (!line) return;
    if (next.order[0].mine) yourTurnTone();
    announce(line);
    debug("turnorder", line);
  }

  function readList(frame) {
    let text;
    if (!state) text = "The turn order is not available yet.";
    else if (!state.open) text = "The turn order is not shown.";
    else text = listLine(state.order);
    remoteModal.fail(frame, text);
  }

  window.addEventListener("message", (event) => {
    const data = event.data || {};
    if (event.source === window && event.origin === TOP_ORIGIN && data.r20a11yTurnOrder) {
      const s = data.r20a11yTurnOrder;
      if (Array.isArray(s.order)) onUpdate({ open: !!s.open, order: s.order });
      return;
    }
    if (event.origin === SHEET_ORIGIN && data.r20a11yTurnOrderKey) readList(event.source);
  });

  document.addEventListener(
    "keydown",
    (event) => {
      if (!isListKey(event)) return;
      event.preventDefault();
      primeAudio();
      readList(null);
    },
    true
  );

  try {
    window.postMessage({ r20a11yTurnOrderRequest: true }, TOP_ORIGIN);
  } catch (e) {
    /* the bridge also posts once Campaign is ready */
  }
})();
