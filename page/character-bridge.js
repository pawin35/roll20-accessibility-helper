/**
 * Feature: the character-model bridge.
 *
 * *** This file runs in the PAGE's world, not the extension's. ***
 *
 * Registered with `"world": "MAIN"` in manifest.json, so it has no access to
 * `chrome.*`, `window.Roll20A11y`, or anything else the isolated world sets up.
 * It exists because the D&D 2024 sheet keeps a character's entire state in a
 * Backbone attribute literally named `store`, reachable only through
 * `Campaign.characters` — a page-world object. The isolated world cannot see
 * any of it.
 *
 * Like `page/tabletop-bridge.js` this is a *dumb* bridge. It answers two
 * requests and does no interpretation:
 *
 *   r20a11yCharacterRequest  → r20a11yCharacterData      the raw integrants
 *   r20a11yOpenSheet         → r20a11yOpenSheetResult    open the sheet dialog
 *   r20a11ySetHp             → r20a11ySetHpResult        write current hit points
 *   r20a11ySetRollMode       → r20a11ySetRollModeResult  write the roll mode
 *
 * All the arithmetic (ability modifiers, proficiency, save DCs, damage) lives
 * in `lib/character-rolls.js` in the isolated world, where it is a pure
 * function of the list posted here and can be regression-tested offline
 * against `test.json`. Nothing about presentation belongs in this file.
 *
 * Keep it self-contained: no globals from the rest of the extension.
 */
(function () {
  "use strict";

  // The page world persists across soft navigations and this file could be
  // injected more than once; wiring the same listener twice double-replies.
  if (window.__r20a11yCharacterBridge) return;
  window.__r20a11yCharacterBridge = true;

  var TOP_ORIGIN = "https://app.roll20.net";

  // The only integrant types the attack rows are derived from. Sending the
  // whole store would be ~100 KB of structured clone per keypress, nearly all
  // of it inventory, features and compendium prose that nothing here reads.
  var WANTED_TYPES = {
    "Attack": true,
    "Damage": true,
    "Ability Score": true,
    "Class Level": true,
    "Spell": true,
    "Spellcasting": true,
    // Item carries `weaponData` (training tier and weapon name) and Proficiency
    // carries what the character is trained in; together they decide whether an
    // attack adds the proficiency bonus.
    "Item": true,
    "Proficiency": true,
    // "Spell Slot" holds the per-level slot totals Roll20 itself uses.
    "Spell Slot": true,
    // The alt+shift+K status readout.
    "Condition": true,
    "Exhaustion": true,
    "Resource": true,
    "Hit Dice": true,
    // A spell attack's DC can come from one it `uses` (the sheet's `p`).
    "Difficulty Class": true,
  };

  var SHEET_FRAME_ID = "advanced-charsheet-dialog__charsheet";

  function post(data) {
    try {
      window.postMessage(data, "*");
    } catch (e) {
      /* same window, so there is nothing else to try */
    }
  }

  // --- Finding the character ---------------------------------------------

  function eachCharacter(fn) {
    var models =
      window.Campaign && Campaign.characters && Campaign.characters.models;
    if (!models) return;
    for (var i = 0; i < models.length; i++) fn(models[i]);
  }

  /** The current player's id, read lazily — it may not exist yet at load. */
  function currentPlayerId() {
    return window.currentPlayer && window.currentPlayer.id ? window.currentPlayer.id : "";
  }

  function isMine(character) {
    var me = currentPlayerId();
    if (!me) return false;
    return String(character.get("controlledby") || "").split(",").indexOf(me) >= 0;
  }

  /**
   * The character to act on.
   *
   * By name when the isolated world supplied one — it reads `#speakingas`, and
   * matching that keeps every roll shortcut agreeing on who is rolling. Falls
   * back to the player's own first controlled character (alphabetically, the
   * same rule `currentCharacterName` uses) so a missing or stale dropdown does
   * not make the shortcut dead.
   *
   * **A name is not unique.** A campaign can hold two characters with the same
   * name — commonly a player's own plus a GM-owned NPC copy — so a bare name
   * match can land on one this player does not control. Reading its store then
   * comes back empty and `showDialog("sheet")` rejects with a Firebase
   * `permission_denied`, which looked exactly like `alt+shift+E` being broken.
   * A name match the player *controls* is therefore preferred over one they do
   * not.
   */
  function findCharacter(name) {
    var byNameMine = null;
    var byName = null;
    var mine = [];
    eachCharacter(function (character) {
      if (name && character.get("name") === name) {
        if (!byName) byName = character;
        if (!byNameMine && isMine(character)) byNameMine = character;
      }
      if (isMine(character)) mine.push(character);
    });
    if (byNameMine) return byNameMine;
    if (byName) return byName;
    if (!mine.length) return null;
    mine.sort(function (a, b) {
      return String(a.get("name") || "").localeCompare(String(b.get("name") || ""));
    });
    return mine[0];
  }

  /**
   * Iterate `attribs.models` directly, not `attribs.each()`: the store loads
   * asynchronously over the socket and `each()` over an empty collection looks
   * identical to a broken selector.
   */
  function storeOf(character) {
    var models = character && character.attribs && character.attribs.models;
    if (!models) return null;
    for (var i = 0; i < models.length; i++) {
      var attr = models[i].attributes || {};
      if (attr.name === "store") {
        return (models[i].get && models[i].get("current")) || null;
      }
    }
    return null;
  }

  /**
   * Make sure the character's attributes are loaded, then run `then()`.
   *
   * Roll20 loads a character's attributes lazily: when its sheet opens, or when
   * a token on the current page represents it. A character with neither has an
   * empty `attribs` — no `store` at all — and every shortcut reading it failed
   * until the sheet was opened. Verified live with Brother Lorian (copy), who
   * had no token on the map. `initAttributesAndAbilities()` is Roll20's own
   * loader (it attaches the Firebase binding and waits for the first value);
   * ~1 s, once per character per page load. Guarded on `backboneFirebase` so
   * it is never attached twice.
   */
  // Loads in flight, by character id. A second request arriving mid-load (say
  // alt+S straight after alt+shift+K) must wait for the same load: by then
  // `backboneFirebase` is already attached but `attribs` is still empty, so
  // without this it read "no store" and failed. Seen live.
  var loading = {};

  function withAttributes(character, then) {
    var attribs = character && character.attribs;
    var id = character && (character.id || (character.get && character.get("id")));
    if (id && loading[id]) {
      loading[id].then(then);
      return;
    }
    if (
      !attribs ||
      attribs.backboneFirebase ||
      (attribs.models && attribs.models.length) ||
      typeof character.initAttributesAndAbilities !== "function"
    ) {
      return then();
    }
    var load;
    try {
      load = Promise.resolve(character.initAttributesAndAbilities());
    } catch (e) {
      load = Promise.resolve();
    }
    var settled = load.then(
      function () {},
      function () {}
    );
    if (id) {
      loading[id] = settled;
      settled.then(function () {
        delete loading[id];
      });
    }
    settled.then(then);
  }

  /**
   * The wanted integrants, **in the store's own key order**.
   *
   * An array, not the object, and the order is load-bearing: Roll20's
   * `%{Name|repeating_attack_$N_attack}` indexes attacks in exactly this
   * sequence (verified live), and an array cannot lose that in transit.
   */
  function integrantsOf(store) {
    var table = store && store.integrants && store.integrants.integrants;
    if (!table) return null;
    var list = [];
    for (var key in table) {
      if (!table.hasOwnProperty(key)) continue;
      var it = table[key];
      if (it && WANTED_TYPES[it.type]) list.push(it);
    }
    // A spell's Spellcasting is found through its source integrant (the
    // integrant at the spell's `sourceID`: a Features, Class, Subclass…), which
    // is none of the types above. Only its ids matter, so a stub of each is
    // appended — after the wanted ones, so their order is untouched.
    var stubbed = {};
    for (var i = 0, n = list.length; i < n; i++) {
      var src = list[i].type === "Spell" && table[list[i].sourceID];
      if (!src || WANTED_TYPES[src.type] || stubbed[src._id]) continue;
      stubbed[src._id] = true;
      list.push({ _id: src._id, type: src.type, name: src.name, sourceID: src.sourceID, parentID: src.parentID });
    }
    return list;
  }

  // --- The character sheet dialog ----------------------------------------

  /**
   * Whether the sheet dialog is up.
   *
   * Roll20 mounts a second, id-less `advanced-sheets` iframe at 0x0 which is
   * present even with no sheet open, so the id *and* a real size are both
   * required.
   */
  function sheetIsOpen() {
    var frame = document.getElementById(SHEET_FRAME_ID);
    return !!(frame && (frame.offsetWidth || frame.offsetHeight));
  }

  /**
   * Open the sheet.
   *
   * `character.view.showDialog("sheet")`, not
   * `d20.engine.openCharacterForToken(id)` — the latter was verified live to
   * return without error and do nothing at all. (`window.d20` is undefined on
   * the VTT besides; it lives on `CharacterSheetsManagerSingleton.d20`.)
   *
   * Newer Roll20 returns a promise here and *rejects* it — Firebase
   * `permission_denied` — when this player cannot open the character, while the
   * call itself throws nothing. Older builds return `undefined` and just work.
   * So the outcome is reported from the promise when there is one: `onOpen()`
   * once the dialog is up, `onFail()` if it rejects. A missing method or a
   * synchronous throw is `onFail()` too. Callers that predate the promise still
   * get `onOpen()` synchronously.
   */
  function openSheet(character, onOpen, onFail) {
    if (!character || !character.view || !character.view.showDialog) return onFail();
    var result;
    try {
      result = character.view.showDialog("sheet");
    } catch (e) {
      return onFail();
    }
    if (result && typeof result.then === "function") {
      result.then(function () { onOpen(); }, function () { onFail(); });
      return;
    }
    onOpen();
  }

  // --- Requests ----------------------------------------------------------

  /**
   * Roll20's own computed summary of the character, kept on the character model
   * as a JSON string: `{ hp: { current, max, temp }, ac: { total }, currency }`.
   *
   * This is where hit points and armour class come from. The alternative is to
   * recompute them — and maximum HP in particular is hit dice plus Constitution
   * plus every bonus, which the store does not hold in one place. It is also
   * what makes the readout work with the sheet closed: `@{Name|hp}` needs the
   * sheet worker running, and this does not.
   */
  function metaOf(character) {
    var raw = character.get("custom_meta1");
    if (!raw) return null;
    if (typeof raw === "object") return raw;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function handleCharacterRequest(request) {
    var reply = { requestId: request.requestId || "", name: "", integrants: null };
    var character = findCharacter(request.name);
    if (!character) {
      reply.error = "no-character";
      return post({ r20a11yCharacterData: reply });
    }
    reply.name = character.get("name") || "";

    var store = storeOf(character);
    var list = integrantsOf(store);
    if (!list) {
      reply.error = "no-store";
      return post({ r20a11yCharacterData: reply });
    }
    reply.integrants = list;
    // Top-level store keys, not integrants: how many slots are *left*, and the
    // live hit points. Totals are derived in the isolated world.
    reply.spellSlots = (store && store.spellSlots) || null;
    reply.hitpoints = (store && store.hitpoints) || null;
    // Hit dice spent live here (`usedHitDiceData`), not on the integrants.
    reply.rest = (store && store.rest) || null;
    reply.meta = metaOf(character);
    sheetComputed(character).then(function (computed) {
      reply.computed = computed;
      post({ r20a11yCharacterData: reply });
    });
  }

  // The sheet's own numbers, from the headless sheet worker that is up from
  // page load whether or not the sheet is open: `pb`, `level`, each
  // `<ability>_mod` and `lvlN_slots_total` (all answered in ~2 ms, measured live). lib/character-rolls.js
  // prefers these to its own arithmetic, which stays as the fallback — the
  // arithmetic got the level wrong once (it read `totalLevel`, which is 1 on
  // every Class Level integrant) and the sheet cannot.
  var COMPUTED = ["pb", "level", "strength_mod", "dexterity_mod", "constitution_mod",
    "intelligence_mod", "wisdom_mod", "charisma_mod"];
  for (var slotLevel = 1; slotLevel <= 9; slotLevel++) COMPUTED.push("lvl" + slotLevel + "_slots_total");

  function sheetComputed(character) {
    var view = character.view;
    var relay = view && (view.headlessRelay || view.relay);
    if (!relay) return Promise.resolve(null);
    var id = character.id || character.get("id");
    return Promise.all(COMPUTED.map(function (property) {
      return relayCall(relay, id, "getComputed", property, [], 800);
    })).then(function (replies) {
      var computed = {};
      var any = false;
      replies.forEach(function (r, i) {
        var value = r && Number(r.result);
        if (r && r.result !== undefined && r.result !== null && r.result !== "" && isFinite(value)) {
          computed[COMPUTED[i]] = value;
          any = true;
        }
      });
      return any ? computed : null;
    });
  }

  // --- Writing hit points ------------------------------------------------
  //
  // Computed attributes live in the **sheet worker**, inside a cross-origin
  // iframe, and the page talks to it over a MessageChannel. Posting
  // `setComputed` on that port runs the sheet's own setter — the same code path
  // as typing into the sheet — which updates `store.hitpoints.currentHP` *and*
  // `custom_meta1` (the blob `@{Name|hp}` actually reads), persists to Firebase
  // and broadcasts to every other relay. Writing the store directly would
  // update one of those and silently desynchronise the rest.

  var RELAY_TIMEOUT_MS = 4000;

  function relayCall(relay, characterId, type, property, args, timeoutMs) {
    return new Promise(function (resolve) {
      var port = relay && relay.channel && relay.channel.port1;
      if (!port) return resolve(null);

      var requestId =
        type + "_" + property + "_" + Date.now() + "_" +
        Math.random().toString(36).slice(2, 7);

      var timer = null;
      function listener(event) {
        if (!event.data || event.data.requestId !== requestId) return;
        port.removeEventListener("message", listener);
        if (timer) clearTimeout(timer);
        resolve(event.data);
      }
      port.addEventListener("message", listener);
      timer = setTimeout(function () {
        port.removeEventListener("message", listener);
        resolve(null);
      }, timeoutMs || RELAY_TIMEOUT_MS);

      try {
        port.postMessage({
          type: type,
          characterId: characterId,
          property: property,
          args: args || [],
          requestId: requestId,
        });
      } catch (e) {
        port.removeEventListener("message", listener);
        if (timer) clearTimeout(timer);
        resolve(null);
      }
    });
  }

  /**
   * A relay whose port actually answers.
   *
   * There are two, and which one is alive depends on page history: the headless
   * relay is normally up from page load, the visible one can be stale. Asking
   * for a value we already have is the cheapest way to find out, and a dead
   * port is indistinguishable from a slow one without it.
   */
  function liveRelay(character) {
    var view = character && character.view;
    var candidates = [];
    if (view && view.headlessRelay) candidates.push(view.headlessRelay);
    if (view && view.relay) candidates.push(view.relay);

    var id = character.id || character.get("id");
    var index = 0;

    function next() {
      if (index >= candidates.length) return Promise.resolve(null);
      var relay = candidates[index++];
      return relayCall(relay, id, "getComputed", "hp", [], 2000).then(function (reply) {
        return reply && reply.result !== undefined ? relay : next();
      });
    }
    return next();
  }

  function handleSetHp(request) {
    var reply = { requestId: request.requestId || "", ok: false };
    var character = findCharacter(request.name);
    if (!character) {
      reply.error = "no-character";
      return post({ r20a11ySetHpResult: reply });
    }

    var value = Math.max(0, Math.round(Number(request.value)));
    if (!isFinite(value)) {
      reply.error = "bad-value";
      return post({ r20a11ySetHpResult: reply });
    }

    var id = character.id || character.get("id");
    liveRelay(character).then(function (relay) {
      if (!relay) {
        reply.error = "no-relay";
        return post({ r20a11ySetHpResult: reply });
      }
      // The setter takes a string, as the sheet's own input would give it.
      relayCall(relay, id, "setComputed", "hp", [String(value)]).then(function (res) {
        if (!res) {
          reply.error = "timeout";
          return post({ r20a11ySetHpResult: reply });
        }
        reply.ok = true;
        // Trust the store over the value we asked for: the setter clamps.
        var store = storeOf(character);
        var current = store && store.hitpoints ? store.hitpoints.currentHP : value;
        reply.current = typeof current === "number" ? current : value;
        post({ r20a11ySetHpResult: reply });
      });
    });
  }

  // --- Writing the roll mode ---------------------------------------------
  //
  // The roll mode is `store.settings.rolls.mode`, and nothing computes or sets
  // it: there is no relay `setComputed` for it. The sheet's own radio writes the
  // store, and the headless worker re-reads the store when it changes — verified
  // live: saving the store here with the sheet closed made the next check roll
  // with disadvantage. Used only while the sheet is shut; with it open the
  // isolated world clicks the radio instead (features/roll-mode-keys.js).
  //
  // ponytail: the save replaces the whole store value, so a worker write landing
  // at the same instant would be lost. Only an open sheet writes, and this path
  // never runs with one open. Upgrade: a relay setter, if Roll20 ever adds one.

  var ROLL_MODES = { Advantage: true, Automatic: true, Disadvantage: true };

  function storeModelOf(character) {
    var models = character && character.attribs && character.attribs.models;
    if (!models) return null;
    for (var i = 0; i < models.length; i++) {
      var attr = models[i].attributes || {};
      if (attr.name === "store") return models[i];
    }
    return null;
  }

  function handleSetRollMode(request) {
    var reply = { requestId: request.requestId || "", ok: false };
    if (!ROLL_MODES[request.mode]) {
      reply.error = "bad-mode";
      return post({ r20a11ySetRollModeResult: reply });
    }
    var character = findCharacter(request.name);
    if (!character) {
      reply.error = "no-character";
      return post({ r20a11ySetRollModeResult: reply });
    }
    var model = storeModelOf(character);
    var cur = model && model.get && model.get("current");
    if (!cur || typeof cur !== "object") {
      reply.error = "no-store";
      return post({ r20a11ySetRollModeResult: reply });
    }
    // A fresh object at every level on the path, so Backbone sees a change.
    var settings = cur.settings || {};
    var next = Object.assign({}, cur, {
      settings: Object.assign({}, settings, {
        rolls: Object.assign({}, settings.rolls, { mode: request.mode }),
      }),
    });
    try {
      model.save({ current: next });
    } catch (e) {
      reply.error = "save-failed";
      return post({ r20a11ySetRollModeResult: reply });
    }
    var after = storeOf(character);
    reply.mode =
      (after && after.settings && after.settings.rolls && after.settings.rolls.mode) || "";
    reply.ok = reply.mode === request.mode;
    if (!reply.ok) reply.error = "not-saved";
    post({ r20a11ySetRollModeResult: reply });
  }

  // --- Free casts ----------------------------------------------------------
  //
  // A free cast (Magic Initiate, Fiendish Legacy) is a Resource the sheet only
  // counts: Roll20's cast spends a slot of the cast level all the same
  // (`useSlotOfLevel`: regular first, else pact) and never the resource. So
  // after the macro cast: spend one use through the worker's own
  // `repeating_resource` setter, wait for the cast's slot write to land, and
  // put that slot back. Regular slots have a worker setter
  // (`lvlN_slots_expended`); pact slots have none, so that pool is written to
  // the store the way the roll-mode key writes it.

  var SLOT_KEYS = ["CANTRIP", "FIRST", "SECOND", "THIRD", "FOURTH",
    "FIFTH", "SIXTH", "SEVENTH", "EIGHTH", "NINTH"];
  var SPEND_WAIT_MS = 15000;
  var SPEND_POLL_MS = 150;

  function resourceLeft(it) {
    if (typeof it.value === "number") return it.value;
    var max = it.maxValueFormula && it.maxValueFormula.flatValue;
    return typeof max === "number" ? max : null;
  }

  function slotLeft(character, pool, key) {
    var store = storeOf(character);
    var slots = store && store.spellSlots && store.spellSlots[pool];
    return slots && typeof slots[key] === "number" ? slots[key] : null;
  }

  function savePactSlots(character, key, value) {
    var model = storeModelOf(character);
    var cur = model && model.get && model.get("current");
    if (!cur || typeof cur !== "object" || !cur.spellSlots) return false;
    var pact = Object.assign({}, cur.spellSlots.currentPactByLevel);
    pact[key] = value;
    var next = Object.assign({}, cur, {
      spellSlots: Object.assign({}, cur.spellSlots, { currentPactByLevel: pact }),
    });
    try {
      model.save({ current: next });
    } catch (e) {
      return false;
    }
    return slotLeft(character, "currentPactByLevel", key) === value;
  }

  /** Wait for the cast to spend from `pool`, then put the slot back. */
  function restoreSlot(character, relay, request, done) {
    var level = request.level;
    var key = SLOT_KEYS[level];
    var before = request.before || {};
    var pool = before.regular > 0 ? "currentByLevel" : before.pact > 0 ? "currentPactByLevel" : null;
    if (!pool || !key) return done("none");
    var was = pool === "currentByLevel" ? before.regular : before.pact;
    var id = character.id || character.get("id");
    var deadline = Date.now() + SPEND_WAIT_MS;

    (function poll() {
      var now = slotLeft(character, pool, key);
      if (now === null || now >= was) {
        if (Date.now() > deadline) return done("not-spent");
        return setTimeout(poll, SPEND_POLL_MS);
      }
      if (pool === "currentPactByLevel") {
        return done(savePactSlots(character, key, was) ? "pact" : "pact-failed");
      }
      relayCall(relay, id, "getComputed", "lvl" + level + "_slots_total", []).then(function (r) {
        var total = r && Number(r.result);
        if (!isFinite(total)) return done("regular-failed");
        relayCall(relay, id, "setComputed", "lvl" + level + "_slots_expended", [String(total - was)])
          .then(function (res) {
            done(res ? "regular" : "regular-failed");
          });
      });
    })();
  }

  function handleFreeCast(request) {
    var reply = { requestId: request.requestId || "", ok: false };
    var character = findCharacter(request.name);
    var store = character && storeOf(character);
    var all = store && store.integrants && store.integrants.integrants;
    if (!all) {
      reply.error = "no-store";
      return post({ r20a11yFreeCastResult: reply });
    }
    var resource = null;
    Object.keys(all).forEach(function (k) {
      var it = all[k];
      if (it && it.type === "Resource" && it.shortID === request.resource) resource = it;
    });
    var left = resource && resourceLeft(resource);
    if (!(left > 0)) {
      reply.error = "none-left";
      return post({ r20a11yFreeCastResult: reply });
    }

    var id = character.id || character.get("id");
    liveRelay(character).then(function (relay) {
      if (!relay) {
        reply.error = "no-relay";
        return post({ r20a11yFreeCastResult: reply });
      }
      // setComputed answers with a *get* of the same args, which for this
      // property is an error string even when the write took (verified live),
      // so the write is confirmed by reading it back instead.
      relayCall(relay, id, "setComputed", "repeating_resource", [request.resource, String(left - 1)])
        .then(function () {
          return relayCall(relay, id, "getComputed", "repeating_resource", [request.resource]);
        })
        .then(function (res) {
          if (!res || Number(res.result) !== left - 1) {
            reply.error = "not-spent";
            return post({ r20a11yFreeCastResult: reply });
          }
          reply.ok = true;
          reply.left = left - 1;
          var useSlots = store.spellSlots && store.spellSlots.useSpellSlotOnCast;
          if (!useSlots) {
            reply.slot = "none";
            return post({ r20a11yFreeCastResult: reply });
          }
          restoreSlot(character, relay, request, function (slot) {
            reply.slot = slot;
            post({ r20a11yFreeCastResult: reply });
          });
        });
    });
  }

  function handleOpenSheet(request) {
    if (sheetIsOpen()) {
      return post({ r20a11yOpenSheetResult: { state: "already" } });
    }
    var character = findCharacter(request.name);
    if (!character) {
      return post({ r20a11yOpenSheetResult: { state: "no-character" } });
    }
    var name = character.get("name") || "";
    openSheet(
      character,
      function () {
        post({ r20a11yOpenSheetResult: { state: "opening", name: name } });
      },
      function () {
        post({ r20a11yOpenSheetResult: { state: "failed" } });
      }
    );
  }

  window.addEventListener("message", function (event) {
    if (event.origin !== TOP_ORIGIN) return;
    var data = event.data || {};
    // Each store reader first makes sure the attributes are loaded.
    var request =
      data.r20a11yCharacterRequest || data.r20a11ySetHp || data.r20a11ySetRollMode || data.r20a11yFreeCast;
    var handler = data.r20a11yCharacterRequest
      ? handleCharacterRequest
      : data.r20a11ySetHp
        ? handleSetHp
        : data.r20a11ySetRollMode
          ? handleSetRollMode
          : data.r20a11yFreeCast
            ? handleFreeCast
            : null;
    if (handler) {
      withAttributes(findCharacter(request.name), function () {
        handler(request);
      });
    } else if (data.r20a11yOpenSheet) {
      handleOpenSheet(data.r20a11yOpenSheet);
    }
  });
})();
