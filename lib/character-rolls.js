/**
 * Attack rows derived from the D&D 2024 sheet's character model.
 *
 * Pure functions over a *list* of integrants — no DOM, no `chrome.*`, no
 * page-world objects — so the whole of the fiddly arithmetic can be exercised
 * offline against `test.json` without a browser. `page/character-bridge.js`
 * supplies the list; `features/attack-shortcuts.js` renders it.
 *
 * A list, deliberately, and not the `store.integrants.integrants` object it
 * comes from: order is how the rows are presented to the user, and an array
 * cannot lose it in transit the way an object's key order theoretically can.
 * It is no longer load-bearing for *correctness* — rows are named by `shortID`,
 * see `rowIdentifier` — but a list that reshuffles between presses would still
 * be a poor thing to arrow through.
 *
 * Everything below is checked against the reference character in `test.json`
 * and against live rolls in the test campaign — see "Attack roll shortcuts" in
 * CLAUDE.md for the transcript.
 */
(function () {
  "use strict";

  const ABILITIES = [
    "Strength", "Dexterity", "Constitution", "Intelligence", "Wisdom", "Charisma",
  ];

  const ABBREV = {
    Strength: "STR",
    Dexterity: "DEX",
    Constitution: "CON",
    Intelligence: "INT",
    Wisdom: "WIS",
    Charisma: "CHA",
  };

  function signed(n) {
    return (n >= 0 ? "+" : "") + n;
  }

  function abbrev(ability) {
    return ABBREV[ability] || ability || "";
  }

  /** `childIDs` is a JSON *string*, and a malformed one must not throw. */
  function childIdsOf(integrant) {
    try {
      const parsed = JSON.parse((integrant && integrant.childIDs) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  // --- Ability scores ----------------------------------------------------
  //
  // Two passes, not one. `Set Base` assigns and `Modify` adds, and the two
  // kinds are interleaved in the store in no particular order — the reference
  // character has a background `Modify` for Wisdom sitting *before* the point
  // buy `Set Base` that would wipe it. Assigning everything first and then
  // applying the increases makes the result independent of that order.

  function abilityScores(list) {
    const scores = {};
    ABILITIES.forEach((ability) => {
      scores[ability] = 10;
    });

    const relevant = list.filter(
      (it) => it && it.type === "Ability Score" && it._enabled !== false
    );

    for (const pass of ["set", "modify"]) {
      for (const it of relevant) {
        if (!(it.ability in scores)) continue;
        const flat = it.valueFormula && it.valueFormula.flatValue;
        if (typeof flat !== "number") continue;
        const isModify = it.calculation === "Modify";
        if (pass === "set" && !isModify) scores[it.ability] = flat;
        if (pass === "modify" && isModify) scores[it.ability] += flat;
      }
    }
    return scores;
  }

  /**
   * `computed` is the sheet's own values (`strength_mod` …, `pb`, `level`) from
   * the bridge, or null; each one present wins over the arithmetic here.
   */
  function abilityMods(list, computed) {
    const scores = abilityScores(list);
    const mods = {};
    ABILITIES.forEach((ability) => {
      const sheet = computed && computed[ability.toLowerCase() + "_mod"];
      mods[ability] =
        typeof sheet === "number" ? sheet : Math.floor((scores[ability] - 10) / 2);
    });
    return mods;
  }

  function modOf(mods, ability) {
    return mods[ability] || 0;
  }

  /**
   * The character's total level. There is one `Class Level` integrant per level
   * gained, and its `level` is the class level that step reached — so a class's
   * level is the highest `level` among its own (`classID`) integrants, and the
   * character's is the sum over classes. `totalLevel` is not the total: it is 1
   * on every integrant of the level-20 test character (verified live, where the
   * sheet rolled Proficiency +6). It still counts as a floor.
   */
  function characterLevel(list, computed) {
    if (computed && typeof computed.level === "number") return computed.level;
    const byClass = {};
    let floor = 0;
    for (const it of list) {
      if (!it || it.type !== "Class Level" || it._enabled === false) continue;
      if (typeof it.totalLevel === "number") floor = Math.max(floor, it.totalLevel);
      const level = Number(it.level);
      if (!it.classID || !Number.isFinite(level)) continue;
      byClass[it.classID] = Math.max(byClass[it.classID] || 0, level);
    }
    let sum = 0;
    for (const id in byClass) sum += byClass[id];
    return Math.max(sum, floor);
  }

  function proficiencyBonus(list, computed) {
    if (computed && typeof computed.pb === "number") return computed.pb;
    return 2 + Math.floor((Math.max(characterLevel(list), 1) - 1) / 4);
  }

  /** How much of the proficiency bonus a given proficiency level is worth. */
  function proficiencyShare(level, pb) {
    if (level === "Not Proficient" || level === "None") return 0;
    if (level === "Expertise") return pb * 2;
    if (level === "Half Proficient") return Math.floor(pb / 2);
    return pb;
  }

  const PROFICIENCY_RANK = {
    "Not Proficient": 0,
    "None": 0,
    "Half Proficient": 1,
    "Proficient": 2,
    "Expertise": 3,
  };

  function rankOf(level) {
    return PROFICIENCY_RANK[level] !== undefined ? PROFICIENCY_RANK[level] : 2;
  }

  /**
   * Whether the character is proficient with the weapon behind an attack.
   *
   * `attack.proficiencyLevel` wins when it is there (Unarmed Strike states
   * "Proficient" outright). Otherwise the weapon is resolved through the
   * attack's `parentID` — a weapon attack hangs off its Item — and the Item's
   * `weaponData` gives both the training tier and the weapon's own name:
   *
   *     weaponData: { category: "Melee", training: "Martial", type: "Longsword" }
   *
   * Either can be what a Weapon-category `Proficiency` integrant names, so both
   * are matched: a class grants "Martial", a species might grant "Longsword".
   * The best matching level wins, so Expertise beats a plain proficiency.
   *
   * Returns "Proficient" when the weapon cannot be resolved at all — a spell
   * attack or a custom one with no Item behind it, which is proficient in
   * practice. But a weapon that *is* resolved and matches nothing is
   * "Not Proficient", which is the case this lookup exists to get right.
   */
  function weaponProficiencyLevel(attack, byId, list) {
    const stated = (attack.attack || {}).proficiencyLevel;
    if (stated) return stated;

    const item = byId[attack.parentID];
    const weapon = item && item.type === "Item" ? item.weaponData : null;
    if (!weapon) return "Proficient";

    let best = "Not Proficient";
    for (const it of list) {
      if (!it || it.type !== "Proficiency" || it._enabled === false) continue;
      if (it.category !== "Weapon") continue;
      if (it.proficiency !== weapon.training && it.proficiency !== weapon.type) continue;
      if (rankOf(it.proficiencyLevel) > rankOf(best)) best = it.proficiencyLevel;
    }
    return best;
  }

  // --- Save DCs ----------------------------------------------------------

  /** A `saveFormula`: a flat value, optionally plus an ability and proficiency. */
  function dcFromFormula(formula, mods, pb) {
    let total = typeof formula.flatValue === "number" ? formula.flatValue : 0;
    const ability = formula.ability;
    if (ability && ability.add && ability.ability) {
      const multiplier =
        typeof ability.multiplier === "number" ? ability.multiplier : 1;
      const share = modOf(mods, ability.ability) * multiplier;
      total += formula.round === "Up" ? Math.ceil(share) : Math.floor(share);
    }
    if (formula.proficiency && formula.proficiency.add) total += pb;
    return total;
  }

  /** The attack's nearest ancestor Spell (Roll20's `findParentOfType`), or null. */
  function spellOf(attack, byId) {
    const seen = {};
    let it = byId[attack.parentID];
    while (it && !seen[it._id]) {
      if (it.type === "Spell") return it;
      seen[it._id] = true;
      it = byId[it.parentID];
    }
    return null;
  }

  /**
   * The integrant that sets a spell attack's ability, DC and bonuses, as the
   * sheet bundle resolves it:
   *
   *   1. a `Difficulty Class` or `Spellcasting` integrant the attack itself
   *      `uses` (its `relations`), which is the sheet's `p`;
   *   2. otherwise by `sourceID` (`P`): the Spellcasting sharing the spell's
   *      `sourceID`, or sitting under the spell's source integrant, or sharing
   *      that source's own `sourceID`;
   *   3. otherwise none — and no ability, as on the sheet.
   *
   * Not `parentID`: a Magic Initiate spell hangs off a list feature, and
   * walking up from it fell back to the character's headline class, which was
   * wrong whenever the two use different abilities.
   */
  function spellcastingFor(attack, byId, list) {
    const relations = attack.relations || {};
    for (const id in relations) {
      if (relations[id] !== "uses") continue;
      const it = byId[id];
      if (it && (it.type === "Difficulty Class" || it.type === "Spellcasting")) return it;
    }
    const spell = spellOf(attack, byId);
    const source = spell && byId[spell.sourceID];
    if (!source) return null;
    const casters = list.filter((it) => it && it.type === "Spellcasting");
    return (
      casters.find((it) => it.sourceID === spell.sourceID || it.parentID === source._id) ||
      casters.find((it) => it.sourceID === source.sourceID) ||
      null
    );
  }

  function namedAbility(ability) {
    return ability && ability !== "none" && ability !== "None" ? ability : null;
  }

  // --- The two labels ----------------------------------------------------

  /**
   * "DEX 13" for anything the target saves against, "attack roll +5" for a
   * roll, "" for an attack that is neither (True Strike's bonus damage).
   *
   * The abbreviation is `save.saveAbility` — the ability the *target* rolls —
   * not the ability that set the DC. That is why Sacred Flame reads "DEX 13"
   * off a Wisdom caster.
   */
  function attackLabel(attack, mods, pb, byId, list) {
    // The sheet's `b` / `I`: the attack's own ability when it names one,
    // otherwise its spellcasting's.
    const caster = () => spellcastingFor(attack, byId, list) || {};
    const ability = () =>
      namedAbility((attack.attack || {}).abilityBonus) || namedAbility(caster().ability);

    const save = attack.save;
    if (save && save.saveAbility) {
      // The sheet's `C` then `S`, first that applies.
      const sc = caster();
      let dc;
      if (typeof save.saveFlat === "number") dc = save.saveFlat;
      else if (sc.type === "Difficulty Class" && sc.valueFormula) dc = dcFromFormula(sc.valueFormula, mods, pb);
      else if (save.saveFormula) dc = dcFromFormula(save.saveFormula, mods, pb) + (save.bonus || 0);
      else if (typeof sc.saveOverride === "number") dc = sc.saveOverride;
      else dc = 8 + pb + modOf(mods, ability()) + (sc.saveBonus || 0) + (save.bonus || 0);
      return abbrev(save.saveAbility) + " " + dc;
    }

    const roll = attack.attack;
    if (!roll) return "";
    // A spell attack (Guiding Bolt, Spiritual Weapon) carries only its type: the
    // bonus is the caster's, PB plus the spellcasting ability, as the DC is —
    // the sheet's `_`, where the Spellcasting's override wins outright.
    if (roll.type === "Spell Attack") {
      const sc = caster();
      if (typeof sc.attackBonusOverride === "number") return "attack roll " + signed(sc.attackBonusOverride);
      return "attack roll " + signed(pb + modOf(mods, ability()) + (roll.bonus || 0) + (sc.attackBonus || 0));
    }
    if (roll.type !== "Melee" && roll.type !== "Ranged") return "";

    const total =
      modOf(mods, roll.abilityBonus) +
      proficiencyShare(weaponProficiencyLevel(attack, byId, list), pb) +
      (roll.bonus || 0);
    return "attack roll " + signed(total);
  }

  /** An attack's first Damage child, or null. */
  function damageOf(attack, byId) {
    for (const id of childIdsOf(attack)) {
      const child = byId[id];
      if (child && child.type === "Damage") return child;
    }
    return null;
  }

  /**
   * "1d8+3", "2d8 Radiant", "2 Bludgeoning", "0 Radiant".
   *
   * `ability` says where the flat part comes from: `"auto"` reuses whatever
   * ability the attack roll uses, `"none"` adds nothing, anything else names
   * an ability outright. A damage with no dice is just its flat total, which
   * is how Unarmed Strike reads "2" and True Strike's bonus reads "0".
   */
  function damageLabel(damage, attack, mods) {
    if (!damage) return "";

    const dice = damage._diceCount || 0;
    const size = damage.diceSize || "";
    let flat = damage._bonus || 0;

    const ability = damage.ability || "none";
    if (ability === "auto") {
      flat += modOf(mods, (attack.attack || {}).abilityBonus);
    } else if (ability !== "none") {
      flat += modOf(mods, ability);
    }

    let text;
    if (dice && size) {
      text = dice + size;
      if (flat) text += signed(flat);
    } else {
      text = String(flat);
    }

    const damageType = damage.damageType || "";
    return damageType ? text + " " + damageType : text;
  }

  // --- The rows ----------------------------------------------------------

  /**
   * One row per *enabled* Attack integrant, in the order the list arrived.
   *
   * Rows the sheet hides are dropped, because the sheet's list is
   * `getAllEnabledByType(ATTACK)` and its `enabled` accounts for cascade flags
   * — an unequipped weapon leaves its attack behind with `_enabled` still true
   * but a `cascades` entry that takes it off the sheet. `index` is kept for
   * presentation only; `id` is what the macro is built from.
   */
  /**
   * How the sheet names a row in a macro.
   *
   * Roll20 accepts three forms, and picks between them by shape (verified in
   * the sheet bundle's `jv`): `$N` is an **index**, a **9-character** string is
   * a `shortID`, and anything else is looked up as a UUID `_id`.
   *
   * The index is the one to avoid. It indexes `attacks.attackDisplay` — the
   * list the COMBAT tab is *showing* — which is filtered by the tab's own
   * search box and dropdown, ordered by a drag-to-reorder `attackDisplayOrder`,
   * and excludes disabled rows. So `$2` means different attacks depending on
   * what the player has typed into a filter box, which is not an identifier at
   * all. `shortID` is what the sheet's own `buildAttackMacro` emits.
   */
  function rowIdentifier(it) {
    const shortId = it.shortID;
    if (typeof shortId === "string" && shortId.length === 9) return shortId;
    // Not a shortID: fall back to the UUID, which Roll20 resolves through
    // `getIntegrantByUUID`. Never fall back to an index.
    return typeof it._id === "string" ? it._id : "";
  }

  /**
   * Whether the sheet hides this integrant.
   *
   * The sheet's `enabled` getter is `_enabled && cascadeFlags.size === 0`, and
   * `cascadeFlags` is hydrated from the serialized `cascades` field — an object
   * mapping each source id to a JSON array of flag names. Unequipping a weapon
   * leaves its Attack `_enabled: true` and instead writes
   * `cascades: { "<item>": "[\"Equip\"]" }` on it, which is what drops it from
   * the COMBAT tab. `_enabled` alone does not tell the story: a row with any
   * cascade entry is off the sheet no matter what `_enabled` says.
   */
  function isHidden(it) {
    if (it._enabled === false) return true;
    return !!(it.cascades && Object.keys(it.cascades).length);
  }

  /**
   * For an attack hanging off a levelled spell, what the level box needs:
   * Roll20's `_attack` on such a row is a full cast (`v9e`: asks the level,
   * spends a slot) and `_attack_dmg` still asks the level (`y9e`, no slot).
   * `damageLevels` is the levels with a slot left, or the spell's own level
   * when there are none — damage spends nothing, so it is still a fair roll
   * after a free cast or the cast that used the last slot. Null otherwise.
   */
  function attackSpell(attack, byId, list, spellSlots) {
    const spell = spellOf(attack, byId);
    if (!spell || !(spell.level > 0) || spell.level > 9) return null;
    const castLevels = castLevelsFor(spell.level, spellSlots);
    return {
      name: spell.name || "",
      level: spell.level,
      castLevels,
      freeCasts: freeCastsFor(spell, list),
      damageLevels: castLevels.length ? castLevels.map((l) => l.level) : [spell.level],
    };
  }

  function attackRows(list, computed, spellSlots) {
    const byId = {};
    for (const it of list) {
      if (it && it._id) byId[it._id] = it;
    }
    const mods = abilityMods(list, computed);
    const pb = proficiencyBonus(list, computed);

    const rows = [];
    for (const it of list) {
      if (!it || it.type !== "Attack") continue;
      // The sheet builds its attack list from `getAllEnabledByType(ATTACK)`,
      // which filters on the cascade-aware `enabled` getter — so both a disabled
      // row and one whose parent item is unequipped must be dropped here.
      if (isHidden(it)) continue;

      const id = rowIdentifier(it);
      if (!id) continue;

      rows.push({
        index: rows.length,
        id,
        name: it.name || "",
        attackLabel: attackLabel(it, mods, pb, byId, list),
        damageLabel: damageLabel(damageOf(it, byId), it, mods),
        spell: attackSpell(it, byId, list, spellSlots),
      });
    }
    return rows;
  }


  // --- Spell slots -------------------------------------------------------
  //
  // Roll20 keeps how many slots are *left* in `store.spellSlots.currentByLevel`
  // and does not store the totals anywhere — the sheet computes them. Two
  // routes, both lifted from the sheet bundle so the numbers agree with what
  // the panel shows:
  //
  //   1. `Spell Slot` integrants, which is what the sheet uses for a character
  //      with a single spellcasting class: one per level, `Set Base` assigning
  //      and `Modify` adding.
  //   2. Roll20's slot table by caster level, which is what it uses when a
  //      character multiclasses. Transcribed verbatim from the bundle.
  //
  // The sheet picks by class count. We try (1) and fall back to (2) when it
  // yields nothing, because a store that has not fully loaded its `Spell Slot`
  // integrants would otherwise report "no spell slots" to a character who
  // plainly has some — a confidently wrong readout, which is worse than an
  // approximate one.

  const SLOT_LEVEL_KEYS = [
    "CANTRIP", "FIRST", "SECOND", "THIRD", "FOURTH",
    "FIFTH", "SIXTH", "SEVENTH", "EIGHTH", "NINTH",
  ];

  // casterLevel → slots at spell levels 1..9.
  const SLOT_TABLE = [
    [0, 0, 0, 0, 0, 0, 0, 0, 0],
    [2, 0, 0, 0, 0, 0, 0, 0, 0],
    [3, 0, 0, 0, 0, 0, 0, 0, 0],
    [4, 2, 0, 0, 0, 0, 0, 0, 0],
    [4, 3, 0, 0, 0, 0, 0, 0, 0],
    [4, 3, 2, 0, 0, 0, 0, 0, 0],
    [4, 3, 3, 0, 0, 0, 0, 0, 0],
    [4, 3, 3, 1, 0, 0, 0, 0, 0],
    [4, 3, 3, 2, 0, 0, 0, 0, 0],
    [4, 3, 3, 3, 1, 0, 0, 0, 0],
    [4, 3, 3, 3, 2, 0, 0, 0, 0],
    [4, 3, 3, 3, 2, 1, 0, 0, 0],
    [4, 3, 3, 3, 2, 1, 0, 0, 0],
    [4, 3, 3, 3, 2, 1, 1, 0, 0],
    [4, 3, 3, 3, 2, 1, 1, 0, 0],
    [4, 3, 3, 3, 2, 1, 1, 1, 0],
    [4, 3, 3, 3, 2, 1, 1, 1, 0],
    [4, 3, 3, 3, 2, 1, 1, 1, 1],
    [4, 3, 3, 3, 3, 1, 1, 1, 1],
    [4, 3, 3, 3, 3, 2, 1, 1, 1],
    [4, 3, 3, 3, 3, 2, 2, 1, 1],
  ];

  /**
   * Whether a `Spell Slot` integrant is a Warlock pact slot. The sheet's
   * `getSlotType`: the slot's own `_slotType` unless unset or "other",
   * otherwise the `casterType` of the `Spellcasting` integrant sharing its
   * `sourceID` (the class's compendium id).
   */
  function isPactSlot(it, list) {
    if (it._slotType && it._slotType !== "other") return it._slotType === "pact";
    const caster = list.find((c) => c && c.type === "Spellcasting" && c.sourceID === it.sourceID);
    return !!caster && String(caster.casterType || "").toLowerCase() === "pact";
  }

  /**
   * Totals from the character's own `Spell Slot` integrants, regular or pact
   * (the sheet keeps the two pools apart). Overwritten slots are dropped: a
   * level-3 Warlock still carries its level-1 slots, cascaded "Overwrite".
   */
  function slotTotalsFromIntegrants(list, pact) {
    const totals = {};
    for (const it of list) {
      if (!it || it.type !== "Spell Slot" || isHidden(it)) continue;
      if (isPactSlot(it, list) !== !!pact) continue;
      const level = it.spellLevel;
      if (typeof level !== "number" || level < 1 || level > 9) continue;
      const value = (it.valueFormula && it.valueFormula.flatValue) || 0;
      if (it.calculation === "Set Base") totals[level] = value;
      else totals[level] = (totals[level] || 0) + value;
    }
    return totals;
  }

  /**
   * Caster level for the table fallback.
   *
   * The sheet weighs each spellcasting class's own level (full counts fully,
   * half halves, third thirds) and only reaches the table when there is more
   * than one. Here the character's total level stands in for the per-class
   * levels, which is exact for a single class and an approximation for a
   * multiclass — and this is only the fallback path in the first place.
   * "other" and "pact" grant no slots on this table and are skipped.
   */
  function casterLevel(list) {
    let divisor = 0;
    for (const it of list) {
      if (!it || it.type !== "Spellcasting" || it._enabled === false) continue;
      const kind = String(it.casterType || "").toLowerCase();
      if (kind === "full") divisor = Math.max(divisor, 3);
      else if (kind === "half") divisor = Math.max(divisor, 2);
      else if (kind === "third") divisor = Math.max(divisor, 1);
    }
    if (!divisor) return 0;

    const level = characterLevel(list);
    if (divisor === 3) return level;
    if (divisor === 2) return Math.floor(level / 2);
    return Math.floor(level / 3);
  }

  function slotTotals(list, computed) {
    // The sheet's own totals (`lvlN_slots_total`) when the bridge got them: the
    // integrant arithmetic below said "3 of 2" at level 3 for a level-20 cleric.
    const sheet = {};
    let fromSheet = false;
    for (let level = 1; level <= 9; level++) {
      const total = computed && computed["lvl" + level + "_slots_total"];
      if (typeof total !== "number") continue;
      fromSheet = true;
      if (total) sheet[level] = total;
    }
    if (fromSheet) return sheet;
    const own = slotTotalsFromIntegrants(list, false);
    for (const level in own) {
      if (own[level]) return own;
    }
    const row = SLOT_TABLE[Math.min(Math.max(casterLevel(list), 0), 20)];
    const totals = {};
    row.forEach((count, i) => {
      if (count) totals[i + 1] = count;
    });
    return totals;
  }

  /**
   * `[{ level, remaining, total }]` for every level with a non-zero total,
   * ascending. Levels the character has no slots at are left out entirely.
   */
  function spellSlotRows(list, spellSlots, computed) {
    const current = (spellSlots && spellSlots.currentByLevel) || {};
    const totals = slotTotals(list, computed);
    const rows = [];
    for (let level = 1; level <= 9; level++) {
      const total = totals[level] || 0;
      if (!total) continue;
      rows.push({
        level,
        remaining: current[SLOT_LEVEL_KEYS[level]] || 0,
        total,
      });
    }
    return rows;
  }

  /**
   * Warlock pact slots, the same shape as `spellSlotRows`: left from
   * `currentPactByLevel`, totals from the pact `Spell Slot` integrants (the
   * sheet has no computed total for them). A level with slots left but no
   * known total still counts, with `total: null`.
   */
  function pactSlotRows(list, spellSlots) {
    const current = (spellSlots && spellSlots.currentPactByLevel) || {};
    const totals = slotTotalsFromIntegrants(list, true);
    const rows = [];
    for (let level = 1; level <= 9; level++) {
      const total = totals[level] || 0;
      const remaining = current[SLOT_LEVEL_KEYS[level]] || 0;
      if (total || remaining) rows.push({ level, remaining, total: total || null });
    }
    return rows;
  }

  /** "Spell slots. Level 1: 2 of 2. Pact magic, level 2: 0 of 2." */
  function spellSlotText(list, spellSlots, computed) {
    const rows = spellSlotRows(list, spellSlots, computed);
    const parts = rows.map((row) => "Level " + row.level + ": " + row.remaining + " of " + row.total + ".");
    for (const row of pactSlotRows(list, spellSlots)) {
      parts.push(
        "Pact magic, level " + row.level + ": " + row.remaining +
          (row.total === null ? " left." : " of " + row.total + ".")
      );
    }

    if (!parts.length) return "You have no spell slots.";
    return "Spell slots. " + parts.join(" ");
  }

  // --- Spells to cast (alt+Q) --------------------------------------------
  //
  // The sheet's cast macro is `repeating_spell-<cantrip|1..9>_<shortID>_spell`.
  // A cantrip casts outright; a levelled spell makes Roll20 ask which slot
  // level to spend, which alt+Q answers from `castLevels` itself.

  /**
   * A spell's free casts with uses left: `Resource` integrants naming it in
   * `relations` as `usedBy` (Magic Initiate, a species' Fiendish Legacy).
   * `[{ id: shortID, name, left }]`. Roll20 never spends these itself; the
   * sheet only shows the count beside the spell.
   */
  function freeCastsFor(spell, list) {
    const casts = [];
    for (const it of list) {
      if (!it || it.type !== "Resource" || isHidden(it)) continue;
      if (!it.relations || it.relations[spell._id] !== "usedBy") continue;
      if (typeof it.shortID !== "string" || it.shortID.length !== 9) continue;
      const left = it.value === "full" || it.value === undefined ? resourceMax(it) : it.value;
      if (typeof left === "number" && left > 0) casts.push({ id: it.shortID, name: it.name || "", left });
    }
    return casts;
  }

  /**
   * The levels a spell of `level` can be cast at: `[{ level, left }]`.
   *
   * Roll20's `useSlotOfLevel` spends a regular slot at the chosen level, or a
   * pact slot when the regular pool there is empty, so a level counts when the
   * two together have one left. With `useSpellSlotOnCast` off Roll20 spends
   * nothing at all, so every level from the spell's own up is offered, with
   * `left: null` (there is no count worth saying).
   */
  function castLevelsFor(level, spellSlots) {
    const levels = [];
    if (!(level > 0)) return levels;
    const spending = !spellSlots || spellSlots.useSpellSlotOnCast !== false;
    const current = (spellSlots && spellSlots.currentByLevel) || {};
    const pact = (spellSlots && spellSlots.currentPactByLevel) || {};
    for (let l = level; l <= 9; l++) {
      const key = SLOT_LEVEL_KEYS[l];
      const left = (current[key] || 0) + (pact[key] || 0);
      if (!spending) levels.push({ level: l, left: null });
      else if (left > 0) levels.push({ level: l, left });
    }
    return levels;
  }

  /**
   * `[{ id, name, level, section, label, castLevels: [{ level, left }],
   * freeCasts: [{ id, name, left }] }]` — cantrips, then prepared and
   * always-prepared spells, by level, in store order within a level.
   * `castLevels` is `castLevelsFor`; with no free casts either, the spell
   * cannot be cast right now.
   */
  function spellRows(list, spellSlots) {
    const rows = [];
    for (const it of list) {
      if (!it || it.type !== "Spell" || isHidden(it)) continue;
      const level = typeof it.level === "number" ? it.level : -1;
      if (level < 0 || level > 9) continue;
      if (level > 0 && !it._prepared && !it.alwaysPrepared) continue;
      // The macro resolves a 9-character shortID only; a UUID is not looked
      // up inside a spell section.
      if (typeof it.shortID !== "string" || it.shortID.length !== 9) continue;

      const castLevels = castLevelsFor(level, spellSlots);
      const freeCasts = level > 0 ? freeCastsFor(it, list) : [];

      let label = (it.name || "") + (level === 0 ? " - cantrip" : " - level " + level);
      if (it.concentration) label += ", concentration";
      if (freeCasts.length) label += ", free cast";
      else if (level > 0 && !castLevels.length) label += ", no slots left";

      rows.push({
        id: it.shortID,
        name: it.name || "",
        level,
        section: level === 0 ? "cantrip" : String(level),
        label,
        castLevels,
        freeCasts,
      });
    }
    // Array.prototype.sort is stable, so store order survives within a level.
    return rows.sort((a, b) => a.level - b.level);
  }

  // --- Status (alt+shift+K) ----------------------------------------------

  /** A Resource's maximum, or null when it is a formula we do not evaluate. */
  function resourceMax(it) {
    const formula = it.maxValueFormula || {};
    if (typeof formula.flatValue !== "number") return null;
    for (const key in formula) {
      if (key !== "flatValue" && formula[key]) return null;
    }
    return Math.max(0, Math.floor(formula.flatValue));
  }

  /**
   * "Prone, Poisoned. Exhaustion 1. Channel Divinity 1 of 2. Hit dice 0 of 1 d8."
   *
   * Conditions are always reported ("No conditions." when there are none);
   * exhaustion only when it is at least 1. Hit dice used are kept in
   * `store.rest.usedHitDiceData`, keyed per class, not on the integrants.
   */
  function statusText(list, rest) {
    const conditions = [];
    let exhaustion = 0;
    const resources = [];
    const diceTotal = {};
    for (const it of list) {
      if (!it || isHidden(it)) continue;
      if (it.type === "Condition" && it._active) {
        conditions.push(it.name || it.defaultName || "");
      } else if (it.type === "Exhaustion" && typeof it.value === "number") {
        exhaustion = Math.max(exhaustion, it.value);
      } else if (it.type === "Resource") {
        const max = resourceMax(it);
        const value = it.value === "full" ? max : it.value;
        if (typeof value !== "number") continue;
        resources.push((it.name || "Resource") + " " + value + (max != null ? " of " + max : "") + ".");
      } else if (it.type === "Hit Dice" && typeof it.dieSize === "number") {
        diceTotal[it.dieSize] = (diceTotal[it.dieSize] || 0) + (it.dieCount || 0);
      }
    }

    const used = {};
    const usedData = (rest && rest.usedHitDiceData) || {};
    for (const key in usedData) {
      const entry = usedData[key] || {};
      if (typeof entry.dieSize === "number") {
        used[entry.dieSize] = (used[entry.dieSize] || 0) + (entry.usedHitDice || 0);
      }
    }

    const parts = [];
    const names = conditions.filter(Boolean);
    parts.push(names.length ? names.join(", ") + "." : "No conditions.");
    if (exhaustion > 0) parts.push("Exhaustion " + exhaustion + ".");
    parts.push(...resources);
    const dice = Object.keys(diceTotal)
      .map(Number)
      .sort((a, b) => a - b)
      .filter((size) => diceTotal[size] > 0)
      .map((size) => Math.max(0, diceTotal[size] - (used[size] || 0)) + " of " + diceTotal[size] + " d" + size);
    if (dice.length) parts.push("Hit dice " + dice.join(", ") + ".");
    return parts.join(" ");
  }

  // --- Hit points and armour class ---------------------------------------

  /**
   * "HP 12 out of 12, with 0 temp HP, AC is at 18."
   *
   * Read from Roll20's own computed summary (`custom_meta1`), falling back to
   * `store.hitpoints` for the live current and temporary values. Maximum HP has
   * no fallback: it is hit dice plus Constitution plus every bonus, and the
   * store does not hold it anywhere, so the sentence simply omits it.
   */
  function stateText(meta, hitpoints) {
    const hp = (meta && meta.hp) || {};
    const ac = (meta && meta.ac) || {};

    const current = hp.current != null ? hp.current : hitpoints && hitpoints.currentHP;
    const max = hp.max;
    const temp = hp.temp != null ? hp.temp : (hitpoints && hitpoints.tempHP) || 0;
    const armour = ac.total;

    if (current == null && armour == null) return "";

    const parts = [];
    if (current != null) {
      parts.push(max != null ? "HP " + current + " out of " + max : "HP " + current);
      parts.push("with " + (temp || 0) + " temp HP");
    }
    if (armour != null) parts.push("AC is at " + armour);
    return parts.join(", ") + ".";
  }

  /** "Longsword (One-Handed) - attack roll +5" */
  function attackText(row) {
    return row.attackLabel ? row.name + " - " + row.attackLabel : row.name;
  }

  /** "Longsword (One-Handed) - damage 1d8+3" */
  function damageText(row) {
    return row.damageLabel ? row.name + " - damage " + row.damageLabel : row.name;
  }

  window.Roll20A11y.characterRolls = {
    abilityScores,
    abilityMods,
    proficiencyBonus,
    attackRows,
    attackText,
    damageText,
    SLOT_LEVEL_KEYS,
    castLevelsFor,
    spellSlotRows,
    pactSlotRows,
    spellSlotText,
    spellRows,
    statusText,
    stateText,
  };
})();
