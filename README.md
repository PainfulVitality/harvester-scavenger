# Harvester & Scavenger

Harvest and loot stuff in Foundry VTT, with checks, rewards, roll tables and macros.

Needs Foundry VTT 14, D&D 5e 6.x, libWrapper, socketlib and an active GM.

## Install

Paste this into **Install Module**, then enable it and the dependencies:

```text
https://github.com/PainfulVitality/harvester-scavenger/releases/latest/download/module.json
```

## How to use

In a token's sheet, open the expanded menu (three-dots) and open **Harvest Settings**. Turn it on, pick a check and add rewards. Double-click the token to harvest or loot.

Items and currency can have fixed or random amounts. Currency uses the system’s current denominations, names and decimal precision. Revealed items can be previewed and posted in chat, even if players don't own the source actor.

Item rewards increase matching inventory stacks, including copies with different artwork or source metadata. Items with different mechanics remain separate.

Harvest rules and progress use one internal world setting, hidden from the normal settings UI. No compendium or journal entries are created. On the first GM load after upgrading, existing data is migrated and verified before the old data compendium is deleted. Unused recipes and deleted-token progress are cleaned up automatically. If the source changes during migration or contains unrelated records, it is kept and the GM is notified.

Reward delivery validates inventory and currency limits before recording an attempt. Stale inventory plans, changed permissions, expired attempts and GM handoffs are rechecked before delivery. A partial or unconfirmed write asks the GM to review the attempt before retrying.

The 0 HP option keeps normal sheet access until the creature is defeated. The GM's right-click settings icon stays available.

After a failed harvest locks a token, the GM can unlock it for another roll or choose **GM • Unlock and Free Loot**. Free loot asks for confirmation, then lets players collect without rolling. **GM • Require Rolls Again** restores the previous check. That button only appears after using Unlock and Free Loot, and saving the token's settings removes it.

World settings let you change the success/failure text and turn off DC colors. [Token Nameplates](https://foundryvtt.com/packages/token-nameplates) is optional and has separate Harvest/Loot labels.

## Development checks

Run `python tools/test_module.py` for automated regression tests. For live checks, copy `tests/foundry-integration.mjs` into a disposable world named `harvest-qa` as `qa.mjs`, add it to that world's `esmodules`, and enable this module, libWrapper and socketlib. Run the GM suite, then join as QA Player in a separate browser session and run the player suite. Reload to verify persistence; enable Token Nameplates to check its optional integration. The harness creates test documents and changes world settings, so use a separate test data directory. The latest observed results are in [tests/live-foundry-results.json](tests/live-foundry-results.json).

Code: [MIT](LICENSE). Sounds: [CC0 from Freesound.org](assets/LICENSE.md).
