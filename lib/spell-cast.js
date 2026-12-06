/**
 * Casting a levelled spell from the keyboard: the slot-level choice and the
 * answer to Roll20's "Cast <spell>" box. Shared by alt+Q
 * (`features/spell-shortcuts.js`) and alt+W / alt+shift+W
 * (`features/attack-shortcuts.js`), because Roll20 raises the same box for a
 * spell's `_spell` macro, for its attack's `_attack` (a full cast, `v9e`) and
 * for its attack's `_attack_dmg` (level only, no slot, `y9e`).
 *
 * The box is SweetAlert2 in the VTT top frame (`.swal2-container` →
 * `select.swal2-select` with values "1".."9", `.swal2-confirm`). It focuses its
 * <select> on open, which would drag focus out of the sheet, so
 * `html.r20a11y-casting` hides it from before the macro is sent and a one-shot
 * observer sets the level and presses OK. `visibility: hidden`, never
 * `display: none` — see styles.css and CLAUDE.md for why.
 *
 * Only the top frame ever calls this; loaded in the sheet frame too so the
 * features that destructure it load in both. Everything it needs from
 * `Roll20A11y` is looked up at call time.
 */
(function () {
  "use strict";

  const A = window.Roll20A11y;

  const CASTING_CLASS = "r20a11y-casting";
  const ANSWER_TIMEOUT_MS = 6000;

  /**
   * Arm a one-shot answer for the level box, then call `send`. The box is
   * hidden by CSS from before it can exist, so it never takes focus; once it
   * appears, the level is chosen and OK pressed, and the class comes off when
   * SweetAlert2 has removed it. `onAnswered` runs once OK has been pressed.
   */
  function castWithLevel(level, frame, send, onAnswered) {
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
      A.debug("spellcast", "answered level box with " + level);
      if (onAnswered) onAnswered();
    }

    observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true });
    timer = window.setTimeout(() => {
      finish();
      if (!answered) {
        A.remoteModal.fail(frame, "Roll20 did not ask for a slot level.");
        A.debug("spellcast", "level box never appeared");
      }
    }, ANSWER_TIMEOUT_MS);
    send();
  }

  /**
   * A free cast: cast at the spell's own level like any other, and once the
   * level box is answered have the bridge spend the use and give back the slot
   * Roll20 took. The use is not spent if the box never appears.
   */
  function castFree(rollAs, spell, free, frame, send, spellSlots) {
    const key = A.characterRolls.SLOT_LEVEL_KEYS[spell.level];
    const before = {
      regular: ((spellSlots && spellSlots.currentByLevel) || {})[key] || 0,
      pact: ((spellSlots && spellSlots.currentPactByLevel) || {})[key] || 0,
    };
    const spend = () =>
      A.spendFreeCast(rollAs, spell.level, free.id, before).then((res) => {
        A.debug("spellcast", "free cast: " + JSON.stringify(res));
        // Spoken in the frame the key came from, like every other failure.
        if (!res || !res.ok) {
          A.remoteModal.fail(frame, "Could not mark the free cast of " + spell.name + " as used.");
        } else if (/failed|not-spent/.test(res.slot)) {
          A.remoteModal.fail(
            frame,
            "A level " + spell.level + " slot may have been spent on the free cast of " + spell.name + "."
          );
        }
      });
    castWithLevel(spell.level, frame, send, spend);
  }

  /**
   * Cast a levelled spell: free casts first, then the levels from
   * `spell.castLevels` ("Level 2, 2 left", or "Level 2" when Roll20 is set not
   * to spend slots). One option is taken without asking; none is a spoken
   * failure. `send` sends the macro; `spell` is `{ name, level, castLevels,
   * freeCasts }` from `lib/character-rolls.js`.
   */
  function castSpell({ frame, rollAs, spell, send, spellSlots }) {
    const options = spell.freeCasts
      .map((f) => ({
        display: "Free cast, " + f.name + ", " + f.left + " left",
        value: "free:" + f.id,
      }))
      .concat(
        spell.castLevels.map((l) => ({
          display: "Level " + l.level + (l.left === null ? "" : ", " + l.left + " left"),
          value: String(l.level),
        }))
      );
    if (!options.length) {
      return A.remoteModal.fail(frame, "No spell slots left for " + spell.name + ".");
    }
    const choose = (value) => {
      if (value.startsWith("free:")) {
        const free = spell.freeCasts.find((f) => "free:" + f.id === value);
        if (free) castFree(rollAs, spell, free, frame, send, spellSlots);
        return;
      }
      castWithLevel(Number(value), frame, send);
    };
    if (options.length === 1) return choose(options[0].value);

    A.remoteModal.open({
      frame,
      title: "Cast " + spell.name,
      label: "Choose a slot level",
      items: options,
      onCommit: choose,
    });
  }

  A.spellCast = { castWithLevel, castSpell };
})();
