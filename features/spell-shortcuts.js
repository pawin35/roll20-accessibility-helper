/**
 * Feature: cast a spell from the keyboard.
 *
 *   alt+Q   open the spell list, then (for a levelled spell) the slot level
 *
 * The list holds cantrips, then prepared and always-prepared spells, level by
 * level — "Sacred Flame - cantrip", "Bless - level 1, concentration". Choosing
 * one sends the sheet's own cast macro:
 *
 *   %{Name|repeating_spell-<cantrip|1..9>_<shortID>_spell}
 *
 * A cantrip casts outright. A levelled spell makes Roll20 open a SweetAlert2
 * box in the VTT top frame ("Cast Bless", a <select> of levels 1..9 whatever
 * the character has left, OK) and then spends a slot of the chosen level. That
 * box would move focus into the top frame — out of the sheet if that is where
 * the user is — so it is answered here instead, from a level the user already
 * picked in our own list (skipped when only one level has slots left).
 *
 * The box is hidden with `visibility: hidden`, never `display: none`. Both stop
 * it taking focus, but `display: none` also stops its close animation, and
 * SweetAlert2 cleans up only when that animation ends: it was left in the
 * document with `aria-hidden="true"` on every other child of <body> — the chat,
 * the sheet and our own live region — which a screen reader hears as a blank
 * page. Verified both ways on the live VTT.
 *
 * The rows come from the character model (`page/character-bridge.js` →
 * `lib/character-rolls.js` `spellRows`), like the attack shortcuts. Registered
 * in both frames; `lib/remote-modal.js` opens each list in the frame the key
 * was pressed in.
 */
(function () {
  "use strict";

  const {
    announce,
    debug,
    choiceModal,
    characterRolls,
    currentCharacterName,
    requestCharacter,
    remoteModal,
  } = window.Roll20A11y;

  const TOP_ORIGIN = "https://app.roll20.net";
  const SHEET_ORIGIN = "https://advanced-sheets.production.roll20preflight.net";

  /** alt+Q only: shift, ctrl and meta all leave it alone. */
  function isSpellKey(event) {
    return (
      event.altKey &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      event.code === "KeyQ"
    );
  }

  // --- Sheet frame ------------------------------------------------------

  if (window.top !== window) {
    document.addEventListener(
      "keydown",
      (event) => {
        if (!isSpellKey(event)) return;
        event.preventDefault();
        if (choiceModal.isOpen()) return;
        try {
          window.parent.postMessage({ r20a11ySpellShortcut: true }, TOP_ORIGIN);
        } catch (e) {
          /* parent unreachable; nothing else this frame can do */
        }
      },
      true
    );
    return;
  }

  // --- Answering Roll20's "Cast <spell>" box ----------------------------

  const CASTING_CLASS = "r20a11y-casting";
  const ANSWER_TIMEOUT_MS = 6000;

  /**
   * Arm a one-shot answer for the level box, then call `send`. The box is
   * hidden by CSS from before it can exist, so it never takes focus; once it
   * appears, the level is chosen and OK pressed, and the class comes off when
   * SweetAlert2 has removed it.
   */
  function castWithLevel(level, frame, send) {
    const root = document.documentElement;
    root.classList.add(CASTING_CLASS);
    let answered = false;
    let observer = null;
    let timer = 0;

    function finish() {
      if (observer) observer.disconnect();
      window.clearTimeout(timer);
      root.classList.remove(CASTING_CLASS);
    }

    function check() {
      const box = document.querySelector(".swal2-container");
      if (answered) {
        if (!box) finish();
        return;
      }
      const select = box && box.querySelector("select.swal2-select");
      const ok = box && box.querySelector(".swal2-confirm");
      if (!select || !ok) return;
      answered = true;
      select.value = String(level);
      ok.click();
      debug("spellshortcuts", "answered level box with " + level);
    }

    observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true });
    timer = window.setTimeout(() => {
      finish();
      if (!answered) {
        remoteModal.fail(frame, "Roll20 did not ask for a slot level.");
        debug("spellshortcuts", "level box never appeared");
      }
    }, ANSWER_TIMEOUT_MS);
    send();
  }

  // --- The lists --------------------------------------------------------

  function sendChat(text) {
    const send = window.Roll20A11y.sendChatText;
    if (typeof send === "function") {
      // "" success message: the cast is announced when its card arrives.
      send(text, null, "");
    } else {
      announce("Could not send: the chat helper is missing.");
      debug("spellshortcuts", "sendChatText not available");
    }
  }

  function macroFor(rollAs, row) {
    return "%{" + rollAs + "|repeating_spell-" + row.section + "_" + row.id + "_spell}";
  }

  function cast(rollAs, row, frame) {
    if (row.level === 0) return sendChat(macroFor(rollAs, row));

    const levels = row.castLevels;
    if (!levels.length) {
      return remoteModal.fail(frame, "No spell slots left for " + row.name + ".");
    }
    const at = (level) =>
      castWithLevel(level, frame, () => sendChat(macroFor(rollAs, row)));
    if (levels.length === 1) return at(levels[0].level);

    remoteModal.open({
      frame,
      title: "Cast " + row.name,
      label: "Choose a slot level",
      items: levels.map((l) => ({
        display: "Level " + l.level + ", " + l.left + " left",
        value: String(l.level),
      })),
      onCommit: (value) => at(Number(value)),
    });
  }

  async function openModal(frame) {
    if (choiceModal.isOpen()) return;

    const name = currentCharacterName();
    if (!name) return remoteModal.fail(frame, "You have no character to cast as.");

    const data = await requestCharacter(name);
    if (!data || !data.integrants) {
      debug("spellshortcuts", "no model: " + ((data && data.error) || "timeout"));
      return remoteModal.fail(frame, "Could not read your character's spells.");
    }

    const rows = characterRolls.spellRows(data.integrants, data.spellSlots);
    if (!rows.length) return remoteModal.fail(frame, "You have no spells prepared.");

    // The character the rows were built for, so a cast cannot go out as
    // someone else if the Speak As dropdown changes while the list is open.
    const rollAs = data.name || name;
    debug("spellshortcuts", "rows: " + rows.length + " for " + rollAs);

    remoteModal.open({
      frame,
      title: "Cast a spell",
      label: "Choose a spell",
      items: rows.map((row) => ({ display: row.label, value: row.id })),
      onCommit: (value) => {
        const row = rows.find((r) => r.id === value);
        if (row) cast(rollAs, row, frame);
      },
    });
  }

  // --- Routing ----------------------------------------------------------

  // One request at a time, as in attack-shortcuts.js.
  let busy = false;

  function doShortcut(frame) {
    if (busy || choiceModal.isOpen()) {
      remoteModal.fail(frame, "Still opening the previous list.");
      return;
    }
    busy = true;
    const done = () => {
      busy = false;
    };
    openModal(frame).then(done, done);
  }

  document.addEventListener(
    "keydown",
    (event) => {
      if (!isSpellKey(event)) return;
      event.preventDefault();
      doShortcut(null);
    },
    true
  );

  window.addEventListener("message", (event) => {
    if (event.origin !== SHEET_ORIGIN) return;
    if (!(event.data && event.data.r20a11ySpellShortcut)) return;
    doShortcut(event.source);
  });
})();
