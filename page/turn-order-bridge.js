/**
 * Feature: the turn-order bridge.
 *
 * *** This file runs in the PAGE's world, not the extension's. ***
 *
 * Registered with `"world": "MAIN"` in manifest.json. The Turn Tracker's list
 * is `Campaign.get("turnorder")`, a page-world object, so the isolated world
 * cannot read it. A dumb bridge, like `character-bridge.js`: it posts the list
 * and does no wording.
 *
 *   r20a11yTurnOrderRequest  → r20a11yTurnOrder   (also posted on every change)
 *
 *   r20a11yTurnOrder { open, order: [{ key, visible, name, custom, mine }] }
 *
 * `order` is the *whole* raw list, in Roll20's order (entry 0 is the current
 * turn), so the isolated world can tell a "next turn" rotation from a re-sort.
 * `visible` and `name` copy what Roll20's own tracker shows a player (read out
 * of vtt.bundle's turn tracker class):
 *
 * - a custom entry (`id "-1"`) is always shown, named by its `custom` text;
 * - a token entry is shown only when it is on the player's active page, not on
 *   the GM or walls layer, and its character is not `hidden`; a token Roll20
 *   cannot find is still listed, nameless;
 * - its name is shown only if `showplayers_name`, or the player controls the
 *   token and `playersedit_name` — otherwise the player sees just the picture.
 *
 * `open` is `initiativepage`: the GM showing the tracker to players.
 *
 * Keep it self-contained: no globals from the rest of the extension.
 */
(function () {
  "use strict";

  if (window.__r20a11yTurnOrderBridge) return;
  window.__r20a11yTurnOrderBridge = true;

  var TOP_ORIGIN = "https://app.roll20.net";
  var HIDDEN_LAYERS = { gmlayer: true, walls: true };

  function post(data) {
    try {
      window.postMessage(data, "*");
    } catch (e) {
      /* same window, so there is nothing else to try */
    }
  }

  function currentPlayerId() {
    return window.currentPlayer && window.currentPlayer.id ? window.currentPlayer.id : "";
  }

  function characterOf(graphic) {
    if (graphic.character) return graphic.character;
    var id = graphic.get("represents");
    return id && Campaign.characters ? Campaign.characters.get(id) : null;
  }

  /** The tabletop-bridge rule: token or character `controlledby` names me; "all" does not count. */
  function isMine(graphic, character) {
    var me = currentPlayerId();
    if (!me) return false;
    if (String(graphic.get("controlledby") || "").split(",").indexOf(me) >= 0) return true;
    return !!character && String(character.get("controlledby") || "").split(",").indexOf(me) >= 0;
  }

  function controls(graphic) {
    try {
      return typeof graphic.currentPlayerControls === "function" && !!graphic.currentPlayerControls();
    } catch (e) {
      return false;
    }
  }

  function describe(item, activePage) {
    if (String(item.id) === "-1") {
      var text = String(item.custom || "");
      return { key: "-1:" + text, visible: true, name: text, custom: true, mine: false };
    }
    var entry = { key: String(item.id), visible: false, name: "", custom: false, mine: false };
    if (!activePage || item._pageid !== activePage.id) return entry;
    var graphic = activePage.thegraphics && activePage.thegraphics.get(item.id);
    if (!graphic) {
      entry.visible = true;
      return entry;
    }
    if (HIDDEN_LAYERS[graphic.get("layer")]) return entry;
    var character = characterOf(graphic);
    if (character && character.get("hidden")) return entry;
    entry.visible = true;
    if (graphic.get("showplayers_name") || (controls(graphic) && graphic.get("playersedit_name"))) {
      entry.name = String(graphic.get("name") || "");
    }
    entry.mine = isMine(graphic, character);
    return entry;
  }

  function snapshot() {
    var list;
    try {
      list = JSON.parse(Campaign.get("turnorder") || "[]");
    } catch (e) {
      list = [];
    }
    if (!Array.isArray(list)) list = [];
    var activePage = null;
    try {
      activePage = Campaign.activePage();
    } catch (e) {
      /* no page yet: every token entry reads as not shown */
    }
    return {
      open: !!Campaign.get("initiativepage"),
      order: list.map(function (item) {
        return describe(item || {}, activePage);
      }),
    };
  }

  function send() {
    post({ r20a11yTurnOrder: snapshot() });
  }

  function start() {
    if (!window.Campaign || typeof Campaign.on !== "function" || !Campaign.pages) {
      setTimeout(start, 500);
      return;
    }
    Campaign.on("change:turnorder change:initiativepage", send);
    window.addEventListener("message", function (event) {
      if (event.origin !== TOP_ORIGIN || event.source !== window) return;
      if (event.data && event.data.r20a11yTurnOrderRequest) send();
    });
    send();
  }

  start();
})();
