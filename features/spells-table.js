/**
 * Feature: table semantics for the spell lists on the SPELLS tab.
 *
 * One table per spell level — each level is its own sticky section holding a
 * `.draggable-list` (rows one `.draggable-list__item` down), with the level's
 * header in the section header beside it, which is why "Add New 1st Level
 * Spell" sits between the lists rather than inside any table.
 *
 * A row is a flat run of sibling divs directly under `.spell-item`, the same
 * shape the COMBAT tab's attacks now use:
 *
 *   .spell-item  (.spell-item--list | .spell-item--card)   whole row is clickable
 *     .spell-item__name-chips        name, prepared toggle, chat button, chips
 *     .spell-item__range             "10 feet"
 *     .spell-item__hit-dc            to-hit, or a save like DEX 13
 *     .spell-item__damage            "1d8" (damage and healing merged)
 *     .spell-item__fullscreen-action casting time, fullscreen layout only
 *     .spell-item__icon-buttons      chat (card view), edit, expand
 *     .spell-item__second-row        card layout only
 *     .spell-item__expanded          source + description, only while expanded
 *
 * Column names come from Roll20's own header spans (Name / Range / Hit / DC /
 * Damage) rather than being invented, with "Actions" added for the icons.
 *
 * Roll20 renames these `spell-item__*` classes on roughly every deploy — the
 * previous set (`.spell-item__top`, `.spell-item__prepare-name-chips`,
 * `.spell-item__attack`/`__dc`, `.spell-item__damage-list`/`__healing`,
 * `.spell-item__icons`) all disappeared at once and left the table silently
 * unbuilt. So this now follows the attacks-table pattern: bail only when the
 * name column itself is missing, and build the table from whatever other cells
 * are found, filling the gaps. A partial rename then costs a column, not the
 * whole table, and the 5 s summary shouts on the console when nothing enhanced.
 *
 * Cells are conditional: a cantrip like Prestidigitation has a name, a range
 * and icons and nothing else. Missing cells get a real empty filler, not just
 * an `aria-colindex` — that lesson came from the attacks table, where index
 * alone did not stop the columns shifting because the screen reader counts
 * cells on a plain `table`.
 *
 * Nothing here checks whether an element is visible. The spells tab's DOM is
 * present from page load but measures 0x0 until the tab is opened, and a
 * visibility gate is what made five earlier attempts to find these rows come
 * back empty.
 */
(function () {
  "use strict";

  const { debug, enhance, markOnce, presentational, setColumn } =
    window.Roll20A11y;

  const SEL_LIST = ".draggable-list";
  const SEL_ROW = ".full-screen-spells__body .spell-item";
  const SEL_NAME = ".spell-item__name-chips";
  // The "Range / Hit / DC / Damage" captions in each level's section header.
  const SEL_HEADER = ".full-screen-spells__sticky-section .section-header__header";

  const COLUMNS = ["Name", "Range", "Hit / DC", "Damage", "Actions"];

  // Direct-child cells in DOM order, each paired with its column. Column 1 is
  // the row header (the name). Column 6 is a trailing headerless cell: the
  // expanded block only exists while a row is open, so naming a column for it
  // is worse than leaving it unnamed.
  const CELLS = [
    [".spell-item__range", 2],
    [".spell-item__hit-dc", 3],
    [".spell-item__damage", 4],
    [".spell-item__icon-buttons", 5],
    [".spell-item__expanded", 6],
  ];

  // Direct children that are not cells and must not be counted as one.
  const SEL_NON_CELL = ".spell-item__fullscreen-action, .spell-item__second-row";

  const COLUMN_COUNT = COLUMNS.length + 1;

  let validated = 0;
  let skipped = 0;

  // "Cantrips", "1st level", … read from the level's own section header, the way
  // actions-table.js names its four lists, so each level is its own named
  // table rather than nine tables all called "Spells". The level text has its
  // own element: the main header around it also holds the slot pips.
  function sectionLabel(list) {
    const section = list.closest(".sticky-section");
    const header =
      section && section.querySelector(".full-screen-spells__sticky-header-level");
    const text = header ? (header.textContent || "").replace(/\s+/g, " ").trim() : "";
    // The header is a bare ordinal ("1st", shown as "1ST"); a table called
    // "1st" says nothing, so it is read as "1st level".
    return /^\d+(st|nd|rd|th)$/i.test(text) ? text + " level" : text;
  }

  function buildHeaderRow(list) {
    const row = document.createElement("div");
    row.className = "r20a11y-visually-hidden";
    row.setAttribute("role", "row");
    COLUMNS.forEach((label, i) => {
      const cell = document.createElement("div");
      cell.setAttribute("role", "columnheader");
      setColumn(cell, i + 1);
      cell.textContent = label;
      row.appendChild(cell);
    });
    list.insertAdjacentElement("afterbegin", row);
  }

  function filler(column) {
    const cell = document.createElement("div");
    cell.className = "r20a11y-visually-hidden";
    cell.setAttribute("role", "cell");
    setColumn(cell, column);
    return cell;
  }

  enhance(SEL_ROW, (row) => {
    if (!markOnce(row, "spells-table")) return;

    const name = row.querySelector(SEL_NAME);

    // Fail safe: without a name column there is no row header to hang a table
    // on, so leave Roll20's markup untouched rather than half-build one.
    if (!name) {
      skipped++;
      return;
    }

    row.setAttribute("role", "row");

    // Column 1: the spell's name, with its prepared toggle, send-to-chat
    // button and any ritual / concentration chips.
    name.setAttribute("role", "rowheader");
    setColumn(name, 1);

    // Later columns are direct children and every one is conditional, so a gap
    // is filled in place, before whichever cell comes next.
    for (let i = 0; i < CELLS.length; i++) {
      const [selector, column] = CELLS[i];
      const cell = row.querySelector(":scope > " + selector);
      if (cell) {
        cell.setAttribute("role", "cell");
        setColumn(cell, column);
        continue;
      }
      // Trailing columns need no filler — nothing after them can be shifted.
      if (column > COLUMNS.length) continue;

      let anchor = null;
      for (let j = i + 1; j < CELLS.length && !anchor; j++) {
        anchor = row.querySelector(":scope > " + CELLS[j][0]);
      }
      const cellFiller = filler(column);
      if (anchor) anchor.insertAdjacentElement("beforebegin", cellFiller);
      else row.appendChild(cellFiller);
    }

    // Divs that are not cells, and separators, would each be miscounted as one.
    for (const child of row.children) {
      if (child.tagName === "HR" || child.matches(SEL_NON_CELL)) {
        presentational(child);
      }
    }

    const list = row.closest(SEL_LIST) || row.parentElement;
    if (list && markOnce(list, "spells-table-container")) {
      list.setAttribute("role", "table");
      list.setAttribute("aria-label", sectionLabel(list) || "Spells");
      list.setAttribute("aria-colcount", String(COLUMN_COUNT));
      buildHeaderRow(list);
      debug(
        "spells",
        "table role applied: " + (sectionLabel(list) || "Spells") + " on ." +
          (list.className || "?").split(/\s+/).join(".") +
          " visible: " + (list.offsetWidth > 0 && list.offsetHeight > 0)
      );
    }

    // Wrappers between the list and its rows would sit illegally in between.
    for (let el = row.parentElement; el && el !== list; el = el.parentElement) {
      presentational(el);
    }

    validated++;
  });

  // Roll20's own header captions would otherwise be read as loose text inside
  // the table, doubling up with the header row injected above.
  enhance(SEL_HEADER, (caption) => {
    if (!markOnce(caption, "spells-header-caption")) return;
    caption.setAttribute("aria-hidden", "true");
  });

  window.setTimeout(() => {
    if (!validated && !skipped) return;
    debug("spells", "rows enhanced: " + validated + ", skipped: " + skipped);
    // Rows matched but not one could be enhanced — the signature of a Roll20
    // markup rename. Say so unconditionally; this is the only feature-side
    // clue that survives with DEBUG off.
    if (skipped && !validated) {
      // eslint-disable-next-line no-console
      console.warn(
        "[r20a11y-spells] " + skipped + " spell rows found but none could be " +
          "turned into a table — the '" + SEL_NAME + "' selector has probably " +
          "been renamed in Roll20's sheet bundle."
      );
    }
  }, 5000);
})();
