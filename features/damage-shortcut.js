/**
 * Feature: roll damage for your last attack or spell.
 *
 *   alt+shift+Q   press the Damage button on your newest roll card that has one
 *
 * An attack or spell card in chat (alt+W, alt+Q, or the sheet's own buttons)
 * carries a Damage button; on a natural 20 that counted it also carries a Crit
 * Damage button. Pressing the button is the only route that rolls a spell's
 * damage at the level it was cast at — the button's `data-args` already holds
 * `spellLevel N`, where the `_attack_dmg` macro would ask for a level again.
 *
 *   button.dnd-2024__roll-action[data-sheet-action="damage"]
 *     data-args="normal:I|<attackId>:I|<damageId>…"    Damage
 *     data-args="critical:I|<attackId>:I|<damageId>…"  Crit Damage
 *     data-args="I|<attackId>:I|<damageId>…"           Damage (a save spell such
 *                                                      as Sacred Flame: no prefix)
 *
 * Which card: the newest of *your own* messages (Roll20's `.you`) holding a
 * Damage button, skipping past later cards that have none — a skill check after
 * the attack does not get in the way. There is no "already rolled" tracking:
 * rolling twice is allowed (Savage Attacker). With both buttons, a short list
 * asks which, Crit Damage first.
 *
 * Roll20 adds the Crit Damage button only when a crit lands on the die that
 * counts and the sheet's "roll damage automatically" setting is off; with that
 * setting on there are no buttons at all and this says so.
 *
 * The button round trip can be slow — ~1 s warm, ~7 s the first time, measured
 * live — so the result claim is widened past the 5 s default. Registered in both frames; the dialog opens in
 * the frame the key was pressed in, like the other shortcuts.
 */
(function () {
  "use strict";

  const { debug, choiceModal, claimNextAnnouncement, remoteModal } = window.Roll20A11y;

  const TOP_ORIGIN = "https://app.roll20.net";
  const SHEET_ORIGIN = "https://advanced-sheets.production.roll20preflight.net";

  function isDamageKey(event) {
    return (
      event.altKey &&
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      event.code === "KeyQ"
    );
  }

  /**
   * Split a card's damage buttons by their `data-args`: "critical:" is Crit
   * Damage, anything else (prefixed "normal:" or unprefixed) is Damage.
   * Returns the index of the first of each, or -1.
   */
  function sortButtons(argsList) {
    let normal = -1;
    let crit = -1;
    argsList.forEach((args, i) => {
      if (/^critical:/.test(String(args || ""))) {
        if (crit < 0) crit = i;
      } else if (normal < 0) {
        normal = i;
      }
    });
    return { normal, crit };
  }

  // --- Sheet frame ------------------------------------------------------

  if (window.top !== window) {
    document.addEventListener(
      "keydown",
      (event) => {
        if (!isDamageKey(event)) return;
        event.preventDefault();
        if (choiceModal.isOpen()) return;
        try {
          window.parent.postMessage({ r20a11yDamageShortcut: true }, TOP_ORIGIN);
        } catch (e) {
          /* parent unreachable; nothing else this frame can do */
        }
      },
      true
    );
    return;
  }

  // --- Top frame --------------------------------------------------------

  const SEL_MESSAGE = "#textchat .content > .message.you[data-messageid]";
  const SEL_BUTTON = 'button[data-sheet-action="damage"]';
  const CLAIM_MS = 15000;

  /** Your newest card with a Damage button, as `{ id, name }`, or null. */
  function latestCard() {
    const messages = document.querySelectorAll(SEL_MESSAGE);
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!message.querySelector(SEL_BUTTON)) continue;
      const title = message.querySelector(".header__title");
      const name = title ? (title.textContent || "").replace(/\s+/g, " ").trim() : "";
      return { id: message.getAttribute("data-messageid"), name: name || "your last roll" };
    }
    return null;
  }

  /**
   * The card's buttons, looked up afresh from its message id every time, so a
   * list left open while the log re-rendered cannot click a detached node.
   */
  function buttonsOf(id) {
    for (const message of document.querySelectorAll(SEL_MESSAGE)) {
      if (message.getAttribute("data-messageid") !== id) continue;
      return Array.prototype.slice.call(message.querySelectorAll(SEL_BUTTON));
    }
    return [];
  }

  function press(card, crit, frame) {
    const buttons = buttonsOf(card.id);
    const which = sortButtons(buttons.map((b) => b.getAttribute("data-args")));
    const button = buttons[crit ? which.crit : which.normal];
    if (!button) {
      remoteModal.fail(frame, "That roll's damage button is gone.");
      return;
    }
    const sound = window.Roll20A11y.requestSound;
    if (typeof sound === "function") sound("roll");
    remoteModal.fail(
      frame,
      "Rolling " + (crit ? "crit damage" : "damage") + " for " + card.name + "."
    );
    claimNextAnnouncement(frame, CLAIM_MS);
    button.click();
    debug("damageshortcut", (crit ? "crit " : "") + "damage pressed for " + card.name);
  }

  function rollDamage(frame) {
    if (choiceModal.isOpen()) return;
    const card = latestCard();
    if (!card) return remoteModal.fail(frame, "No roll with damage found.");

    const which = sortButtons(buttonsOf(card.id).map((b) => b.getAttribute("data-args")));
    if (which.crit < 0) return press(card, false, frame);
    if (which.normal < 0) return press(card, true, frame);

    remoteModal.open({
      frame,
      title: "Damage for " + card.name,
      label: "Choose damage",
      items: [
        { display: "Crit Damage", value: "crit" },
        { display: "Damage", value: "normal" },
      ],
      onCommit: (value) => press(card, value === "crit", frame),
    });
  }

  document.addEventListener(
    "keydown",
    (event) => {
      if (!isDamageKey(event)) return;
      event.preventDefault();
      rollDamage(null);
    },
    true
  );

  window.addEventListener("message", (event) => {
    if (event.origin !== SHEET_ORIGIN) return;
    if (!(event.data && event.data.r20a11yDamageShortcut)) return;
    rollDamage(event.source);
  });

})();
