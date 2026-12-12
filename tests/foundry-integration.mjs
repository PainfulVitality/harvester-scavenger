// Run only in a DISPOSABLE world named harvest-qa. Add this file as qa.mjs
// to world.esmodules. Enable this module, libWrapper and socketlib first.
// This harness uses real Documents, native D&D rolls, sockets and module UIs.
// Controlled dice are restored immediately after each native check.
const MODULE = "harvester-scavenger";
Hooks.once("init", () => {
  if (game.world.id === "harvest-qa") game.settings.register("world", "harvestLiveQA", {
    scope: "world", config: false, type: Object, default: {}
  });
});
Hooks.once("ready", async () => {
  if (game.world.id !== "harvest-qa") return;
  const imports = async () => {
    const root = `/modules/${MODULE}/scripts/`;
    const [store, inventory, rewards, rules, authority, preview, wording, chance, appearance] = await Promise.all(
      ["store", "inventory", "rewards", "rules", "authority", "preview", "wording", "chance", "appearance"]
        .map(name => import(`${root}${name}.mjs`)));
    return { store, inventory, rewards, rules, authority, preview, wording, chance, appearance };
  };
  const expect = (condition, message = "Assertion failed") => { if (!condition) throw new Error(message); };
  const clone = foundry.utils.deepClone;
  const count = (actor, name) => actor.items.filter(item => item.name === name).reduce((sum, item) => sum + (item.system.quantity ?? 1), 0);
  const rejects = async (operation, pattern) => {
    try { await operation(); } catch (error) { if (pattern) expect(pattern.test(error.message), error.message); return; }
    throw new Error("Operation unexpectedly succeeded");
  };
  const getFixture = () => game.settings.get("world", "harvestLiveQA");
  async function fixture() {
    const existing = getFixture();
    if (existing.hero && game.actors.has(existing.hero)) return existing;
    expect(game.user.isGM, "The GM must prepare the test fixture first");
    const player = game.users.find(user => user.name === "QA Player") ?? await User.create({ name: "QA Player", role: CONST.USER_ROLES.PLAYER });
    const scene = await Scene.create({ name: "Harvester QA Board", active: true, width: 1800, height: 1400,
      padding: 0, tokenVision: false, grid: { type: 1, size: 100, distance: 5 }, backgroundColor: "#203128" });
    await scene.view();
    const hero = await Actor.create({ name: "QA Hero", type: "character", ownership: { default: 0, [player.id]: 3 },
      system: { abilities: { wis: { value: 14 } }, attributes: { hp: { value: 10, max: 10 } } } });
    const source = await Actor.create({ name: "QA Harvest Source", type: "npc", ownership: { default: 0 } });
    const [heroToken] = await scene.createEmbeddedDocuments("Token", [(await hero.getTokenDocument({ x: 300, y: 200, actorLink: true, name: "QA Hero" })).toObject()]);
    const herb = await Item.create({ name: "QA Herb", type: "loot", ownership: { default: 0 }, system: { quantity: 37,
      description: { value: '<p>Public herb description</p><div class="secret">QA SECRET REWARD TEXT</div>' } } });
    const table = await RollTable.create({ name: "QA Reward Table", formula: "1d1", results: [{
      type: CONST.TABLE_RESULT_TYPES.DOCUMENT, documentUuid: herb.uuid, name: herb.name, range: [1, 1], weight: 1
    }] });
    const [tool] = await hero.createEmbeddedDocuments("Item", [{ name: "QA Herbalism Kit", type: "tool",
      system: { quantity: 1, type: { value: "art", baseItem: "herb" }, ability: "wis" } }]);
    const macro = await Macro.create({ name: "QA Reward Macro", type: "script", ownership: { default: 3 },
      command: 'await actor.setFlag("world", "qaMacroCalls", (actor.getFlag("world", "qaMacroCalls") ?? 0) + 1);' });
    await player.update({ character: hero.id });
    const data = { hero: hero.id, source: source.id, scene: scene.id, heroToken: heroToken.uuid,
      herb: herb.id, table: table.id, tool: tool.id, macro: macro.id, player: player.id };
    await game.settings.set("world", "harvestLiveQA", data);
    return data;
  }
  async function context() {
    const f = await fixture();
    const lib = await imports();
    const hero = game.actors.get(f.hero), scene = game.scenes.get(f.scene), source = game.actors.get(f.source);
    const herb = game.items.get(f.herb), table = game.tables.get(f.table), macro = game.macros.get(f.macro);
    const base = overrides => ({ ...lib.rules.defaultRules(), mode: "free", distance: 0, harvestLimit: 3,
      naturalOne: "none", critical: "no", revealItems: true, revealTables: true, revealCurrency: true,
      base: { items: [{ uuid: herb.uuid, quantity: 2 }], tables: [], currency: [] }, ...overrides });
    let position = scene.tokens.size;
    const node = async (name, rules = base()) => {
      const tokenData = await source.getTokenDocument({ name, x: 100 + position % 12 * 100, y: 500 + Math.floor(position++ / 12) * 100, actorLink: false });
      const [token] = await scene.createEmbeddedDocuments("Token", [tokenData.toObject()]);
      await lib.store.saveRules(token, rules);
      return token;
    };
    const attempt = async (token, face, rollMode = "public") => {
      const lease = await lib.authority.request("begin", token, { actorUuid: f.heroToken });
      let messageId;
      if (lease.mode !== "free") {
        const original = CONFIG.Dice.randomUniform;
        try {
          if (face !== undefined) CONFIG.Dice.randomUniform = () => 1 - (face - 0.5) / 20;
          const config = { target: lease.dc, [lease.mode]: lease.key };
          if (lease.mode === "tool") {
            const tool = hero.items.get(f.tool);
            Object.assign(config, { ability: tool.system.ability || undefined, bonus: tool.system.bonus, prof: tool.system.prof, item: tool });
          }
          const message = { rollMode, data: { speaker: CONFIG.ChatMessage.documentClass.getSpeaker({ actor: hero, token: await fromUuid(f.heroToken) }),
            flags: { [MODULE]: { check: { nonce: lease.nonce, actorUuid: hero.uuid } } } } };
          const method = { skill: "rollSkill", ability: "rollAbilityCheck", tool: "rollToolCheck" }[lease.mode];
          const rolls = await hero[method](config, { configure: false }, message);
          expect(rolls?.length && rolls[0].parent?.id, "Native D&D check did not create its ChatMessage");
          if (face !== undefined) expect(rolls[0].d20.results.find(result => result.active && !result.discarded)?.result === face, "Controlled native d20 was not applied");
          messageId = rolls[0].parent.id;
        } finally { CONFIG.Dice.randomUniform = original; }
      }
      return lib.authority.request("finish", token, { nonce: lease.nonce, messageId });
    };
    return { ...lib, f, hero, scene, source, herb, table, macro, base, node, attempt };
  }
  class LiveReport extends foundry.applications.api.ApplicationV2 {
    static DEFAULT_OPTIONS = { id: "harvest-live-qa-report", position: { width: 890, height: 720, left: 20, top: 20 },
      window: { title: "Harvester Live Regression QA" } };
    results = game.user.getFlag("world", "harvestQAReport")?.results ?? [];
    busy = false;
    status = "Ready";
    async _renderHTML() {
      const root = document.createElement("section"); root.style.cssText = "padding:14px;display:flex;flex-direction:column;gap:12px;overflow:auto";
      const meta = document.createElement("p"); meta.textContent = `Foundry ${game.version} | D&D ${game.system.version} | Module ${game.modules.get(MODULE)?.version ?? "not installed"} | User ${game.user.name} | ${this.status}`; root.append(meta);
      const controls = document.createElement("div"); controls.style.cssText = "display:flex;gap:8px;flex-wrap:wrap";
      for (const [label, action] of game.user.isGM ? [["Run GM feature suite", "gm"], ["Prepare player UI", "prepare"], ["Verify persistence", "persistence"], ["Check optional nameplates", "nameplates"]] : [["Run player feature suite", "player"], ["Open player harvest UI", "open"]]) {
        const button = document.createElement("button"); button.type = "button"; button.textContent = label; button.disabled = this.busy;
        button.addEventListener("click", () => this.run(action)); controls.append(button);
      }
      root.append(controls);
      const summary = document.createElement("strong"); summary.textContent = `${this.results.filter(r => r.pass).length} PASS | ${this.results.filter(r => !r.pass).length} FAIL`; root.append(summary);
      const pre = document.createElement("pre"); pre.style.cssText = "white-space:pre-wrap;overflow:auto;font-size:12px;user-select:text";
      pre.textContent = this.results.map(result => `${result.pass ? "PASS" : "FAIL"} ${result.name}${result.error ? `\n${result.error}` : ""}`).join("\n"); root.append(pre);
      return root;
    }
    _replaceHTML(result, content) { content.replaceChildren(result); }
    async test(name, fn) {
      this.results = this.results.filter(result => result.name !== name);
      this.status = `Running: ${name}`; await this.render();
      try { await fn(); this.results.push({ name, pass: true }); }
      catch (error) { this.results.push({ name, pass: false, error: error.stack ?? String(error) }); console.error(`QA FAILED: ${name}`, error); }
      await this.render();
    }
    async run(kind) {
      if (this.busy) return;
      this.busy = true;
      if (["gm", "player"].includes(kind)) this.results = [];
      try {
        if (kind === "gm") await this.gm();
        else if (kind === "player") await this.player();
        else if (kind === "prepare") await this.prepare();
        else if (kind === "open") { const c = await context(); await game.modules.get(MODULE).api.open(await fromUuid(c.f.playerNode)); }
        else if (kind === "persistence") await this.persistence();
        else if (kind === "nameplates") await this.nameplates();
      } catch (error) { this.results.push({ name: `${kind} suite setup`, pass: false, error: error.stack }); }
      finally {
        this.busy = false; this.status = "Complete";
        await game.user.setFlag("world", "harvestQAReport", { results: this.results, core: game.version, system: game.system.version, module: game.modules.get(MODULE)?.version, at: new Date().toISOString() });
        await this.render();
      }
    }
    async gm() {
      expect(game.modules.get(MODULE)?.api, "Enable Harvester & Scavenger, libWrapper and socketlib, then reload");
      const c = await context(); const { hero, herb, store, inventory, authority, base, node, attempt, f } = c;
      await this.test("Module starts with only libWrapper and socketlib required", () => {
        expect(game.modules.get("lib-wrapper")?.active && game.modules.get("socketlib")?.active);
        expect(!!game.modules.get(MODULE).api);
      });
      await this.test("Repeated native item deliveries increase one stack using reward units", async () => {
        const before = count(hero, herb.name);
        await inventory.grantInventory([{ item: herb, quantity: 2 }], hero, "qa-units");
        await inventory.grantInventory([{ item: herb, quantity: 3 }], hero, "qa-stack");
        expect(count(hero, herb.name) === before + 5);
        expect(hero.items.filter(i => i.name === herb.name && !i.system.container).length === 1);
        expect(herb.system.quantity === 37);
      });
      await this.test("A real D&D compendium potion stacks onto a manually copied inventory item", async () => {
        const pack = game.packs.get("dnd5e.equipment24") ?? game.packs.get("dnd5e.items");
        const index = await pack.getIndex(); const entry = index.find(item => /potion.*healing/i.test(item.name));
        expect(entry, "No healing potion was found in the installed system");
        const potion = await pack.getDocument(entry._id); const data = potion.toObject(); delete data._id;
        data._stats ??= {}; data._stats.compendiumSource = potion.uuid; data.system.quantity = 2; data.img = "icons/svg/potion.svg";
        const recipient = await Actor.create({ name: "QA Potion Recipient", type: "character" });
        const [owned] = await recipient.createEmbeddedDocuments("Item", [data]);
        await inventory.grantInventory([{ item: potion, quantity: 3 }], recipient, "qa-compendium");
        expect(recipient.items.get(owned.id).system.quantity === 5, "Compendium reward created a duplicate rather than updating the owned potion");
      });
      await this.test("Non-physical features and containers create distinct documents", async () => {
        const feature = await Item.create({ name: "QA Feature", type: "feat" });
        const bag = await Item.create({ name: "QA Container", type: "container" });
        const features = hero.items.filter(i => i.name === feature.name).length, bags = hero.items.filter(i => i.name === bag.name).length;
        await inventory.grantInventory([{ item: feature, quantity: 2 }, { item: bag, quantity: 2 }], hero, "qa-distinct");
        expect(hero.items.filter(i => i.name === feature.name).length === features + 2);
        expect(hero.items.filter(i => i.name === bag.name).length === bags + 2);
      });
      await this.test("Item and currency rewards, roll tables, receipts and depletion", async () => {
        const token = await node("QA Mixed Rewards", base({ harvestLimit: 1, base: { items: [{ uuid: herb.uuid, quantity: 2 }],
          tables: [{ uuid: c.table.uuid, quantity: 1 }], currency: [{ denomination: "gp", quantity: 4 }] } }));
        const items = count(hero, herb.name), gp = hero.system.currency.gp;
        const result = await attempt(token);
        expect(!result.warning, result.warning); expect(result.harvests === 1 && result.status === "depleted");
        expect(count(hero, herb.name) === items + 3 && hero.system.currency.gp === gp + 4);
        expect(game.messages.contents.at(-1).content.includes("harvest-chat-card"));
        await rejects(() => attempt(token), /depleted/);
      });
      await this.test("Random item and currency quantities remain within configured bounds", async () => {
        const token = await node("QA Random Rewards", base({ base: { items: [{ uuid: herb.uuid, quantity: 1, randomQuantity: true, minQuantity: 2, maxQuantity: 4 }],
          tables: [], currency: [{ denomination: "gp", quantity: 1, randomQuantity: true, minQuantity: 1, maxQuantity: 3 }] } }));
        const items = count(hero, herb.name), gp = hero.system.currency.gp;
        const result = await attempt(token); expect(!result.warning, result.warning);
        expect(count(hero, herb.name) - items >= 2 && count(hero, herb.name) - items <= 4);
        expect(hero.system.currency.gp - gp >= 1 && hero.system.currency.gp - gp <= 3);
      });
      for (const mode of ["skill", "ability", "tool"]) await this.test(`Native D&D ${mode} check validates its real ChatMessage and delivers rewards`, async () => {
        const token = await node(`QA Native ${mode}`, base({ mode, dc: 1 })); const before = count(hero, herb.name);
        const result = await attempt(token, 12); expect(!result.warning, result.warning); expect(result.harvests === 1 && count(hero, herb.name) === before + 2);
      });
      await this.test("Blind native checks hide totals and keep receipts GM-only", async () => {
        const token = await node("QA Blind Check", base({ mode: "skill", dc: 1 }));
        const result = await attempt(token, 12, "blind");
        const receipt = game.messages.contents.at(-1);
        expect(!result.warning, result.warning); expect(result.total === null, JSON.stringify({ total: result.total, blind: receipt.blind, whisper: receipt.whisper }));
        expect(receipt.blind && receipt.whisper.length > 0 && receipt.whisper.every(id => game.users.get(id)?.isGM));
      });
      await this.test("Native failed checks consume a failure and GM unlock/reset restores availability", async () => {
        const token = await node("QA Failure", base({ mode: "skill", dc: 99, harvestLimit: 1 }));
        const before = count(hero, herb.name); const result = await attempt(token, 10);
        expect(result.outcome === "failure" && result.failures === 1 && result.status === "locked"); expect(count(hero, herb.name) === before);
        await authority.configureNode(token, "unlock"); expect((await store.readHarvest(token)).state.failures === 0);
        await authority.configureNode(token, "reset"); expect((await store.readHarvest(token)).state.harvests === 0);
      });
      await this.test("Natural 20 doubles rewards and threshold bonuses apply", async () => {
        const token = await node("QA Critical", base({ mode: "skill", dc: 1, critical: "yes", thresholds: [{ above: 1, double: false,
          items: [{ uuid: herb.uuid, quantity: 1 }], tables: [], currency: [] }] })); const before = count(hero, herb.name);
        const result = await attempt(token, 20); expect(!result.warning, result.warning); expect(result.outcome === "critical" && count(hero, herb.name) === before + 6);
      });
      await this.test("Natural 1 locks all remaining attempts; alternate mishap rewards are separate", async () => {
        const token = await node("QA Natural One", base({ mode: "skill", dc: 1, naturalOne: "lock" }));
        const failed = await attempt(token, 1); expect(failed.status === "locked" && failed.failures === 3);
        await authority.configureNode(token, "save", base({ mode: "skill", dc: 99, naturalOne: "reward", mishap: { items: [{ uuid: herb.uuid, quantity: 5 }], tables: [], currency: [] } }));
        await authority.configureNode(token, "reset"); const before = count(hero, herb.name);
        const result = await attempt(token, 1); expect(result.outcome === "mishap" && count(hero, herb.name) === before + 5);
      });
      await this.test("Alternate natural-20 rewards replace the base reward", async () => {
        const token = await node("QA Alternate Critical", base({ mode: "skill", dc: 99, critical: "reward",
          criticalRewards: { items: [{ uuid: herb.uuid, quantity: 7 }], tables: [], currency: [] } })); const before = count(hero, herb.name);
        const result = await attempt(token, 20); expect(result.outcome === "critical" && count(hero, herb.name) === before + 7);
      });
      await this.test("Duplicate finish requests cannot deliver the same attempt twice", async () => {
        const token = await node("QA Concurrent Finish"); const before = count(hero, herb.name);
        const lease = await authority.request("begin", token, { actorUuid: f.heroToken });
        const results = await Promise.allSettled(Array.from({ length: 5 }, () => authority.request("finish", token, { nonce: lease.nonce })));
        expect(results.filter(result => result.status === "fulfilled").length === 1); expect(count(hero, herb.name) === before + 2);
      });
      await this.test("Simultaneous harvest nodes preserve the shared recipient stack and each node's progress", async () => {
        const a = await node("QA Concurrent A"), b = await node("QA Concurrent B"), before = count(hero, herb.name);
        const result = await Promise.all([attempt(a), attempt(b)]); expect(result.every(r => !r.warning), JSON.stringify(result));
        expect(count(hero, herb.name) === before + 4 && (await store.readHarvest(a)).state.harvests === 1 && (await store.readHarvest(b)).state.harvests === 1);
      });
      await this.test("GM reward macros execute once and receive the recipient actor", async () => {
        const token = await node("QA GM Macro", base({ macro: c.macro.uuid, macroClient: "gm" })); const before = hero.getFlag("world", "qaMacroCalls") ?? 0;
        const result = await attempt(token); expect(!result.warning, result.warning); expect(hero.getFlag("world", "qaMacroCalls") === before + 1);
      });
      await this.test("Hidden previews and secret HTML remain hidden; revealed previews are read-only", async () => {
        const token = await node("QA Hidden", base({ revealItems: false, description: '<p>Visible</p><div class="secret">QA SECRET NODE TEXT</div>' }));
        const view = await authority.request("view", token); expect(view.items[0].unknown && !view.description.includes("QA SECRET"));
        await rejects(() => authority.request("inspect", token, { reference: "item:0" }));
        await authority.configureNode(token, "save", base()); const snapshot = await authority.request("inspect", token, { reference: "item:0" });
        expect(!snapshot.item.system.description.value.includes("QA SECRET"));
        await authority.request("shareReward", token, { reference: "item:0" }); expect(game.messages.contents.at(-1).getFlag(MODULE, "sharedReward"));
        expect(!game.messages.contents.at(-1).system.description.includes("QA SECRET"), "Shared chat card leaked a secret block");
      });
      await this.test("Defeated-only gating preserves the living actor and enables loot at zero HP", async () => {
        const token = await node("QA Defeated Only", base({ defeatedOnly: true, lootMode: true })); await token.actor.update({ "system.attributes.hp.max": 10, "system.attributes.hp.value": 5 });
        const living = await authority.request("view", token);
        expect(living.status === "blocked", JSON.stringify({ status: living.status, hp: token.actor.system.attributes.hp })); await rejects(() => attempt(token), /0 hit points/);
        await token.actor.update({ "system.attributes.hp.value": 0 }); expect((await authority.request("view", token)).status === "ready");
      });
      await this.test("World defaults and actor templates preserve inheritance and removal", async () => {
        const template = await Actor.create({ name: "QA Template", type: "npc" });
        await store.saveRules(null, base({ name: "QA Defaults" })); expect((await store.readHarvest(template)).rules.name === "QA Defaults");
        await store.saveRules(template, base({ name: "QA Actor Template", lootMode: true })); expect(store.isHarvest(template) && store.usesLootWording(template));
        await store.removeHarvest(template); expect(!store.isHarvest(template) && (await store.readHarvest(template)).rules.name === "QA Defaults"); await store.removeHarvest(null);
      });
      await this.test("Old compendium data migrates, preserves progress and is deleted only after verification", async () => {
        expect(!game.packs.has(`world.${MODULE}-data`), "Unexpected existing legacy pack in disposable QA world");
        const tokenData = await c.source.getTokenDocument({ name: "QA Legacy Node", x: 1400, y: 900 });
        const [token] = await c.scene.createEmbeddedDocuments("Token", [tokenData.toObject()]);
        const pack = await foundry.documents.collections.CompendiumCollection.createCompendium({ name: `${MODULE}-data`, label: "QA Legacy Data", type: "JournalEntry" });
        const recipe = await CONFIG.JournalEntry.documentClass.create({ name: "QA Legacy Recipe", flags: { [MODULE]: { rules: base() } } }, { pack: pack.collection });
        await CONFIG.JournalEntry.documentClass.create({ name: token.uuid, flags: { [MODULE]: { state: { ...c.rules.defaultState(), harvests: 1 } } } }, { pack: pack.collection });
        await token.update({ flags: { [MODULE]: { recipe: recipe.id, enabled: false } } });
        const data = clone(game.settings.get(MODULE, store.STORAGE)); delete data.legacyDigest; await game.settings.set(MODULE, store.STORAGE, data);
        const migrator = await import(`/modules/${MODULE}/scripts/store.mjs?live-migration=${Date.now()}`); await migrator.initializeStorage();
        expect(!game.packs.has(pack.collection)); expect((await store.readHarvest(token)).state.harvests === 1);
        await token.update({ flags: { [MODULE]: { enabled: true } } });
        expect(game.journal.size === 0, "Migration created world journal clutter");
      });
      await this.test("Internal storage is hidden, small and independent of journals/compendia", () => {
        expect(game.settings.settings.get(`${MODULE}.${store.STORAGE}`).config === false);
        expect(game.journal.size === 0 && !game.packs.has(`world.${MODULE}-data`));
        expect(JSON.stringify(game.settings.get(MODULE, store.STORAGE)).length < 100000, "Small QA world produced unexpectedly large harvest data");
      });
      await this.test("Persistence fixture is committed for verification after a real browser reload", async () => {
        const token = await node("QA Persistence"); await attempt(token);
        const fixture = getFixture(); fixture.persistence = token.uuid; fixture.persistedQuantity = count(hero, herb.name); await game.settings.set("world", "harvestLiveQA", fixture);
      });
      await this.prepare();
    }
    async prepare() {
      const c = await context();
      await this.test("Prepare a player-owned hero, adjacent visible harvest and player-scoped macro", async () => {
        const token = await c.node("QA Player UI", c.base({ distance: 1, harvestLimit: 10, macro: c.macro.uuid, macroClient: "player",
          base: { items: [{ uuid: c.herb.uuid, quantity: 2 }], tables: [], currency: [{ denomination: "gp", quantity: 2 }] } }));
        await token.update({ x: 400, y: 200 }); await (await fromUuid(c.f.heroToken)).update({ x: 300, y: 200 });
        const [far] = await c.scene.createEmbeddedDocuments("Token", [(await c.hero.getTokenDocument({ name: "QA Distant Hero", x: 1400, y: 200, actorLink: true })).toObject()]);
        const playerNodes = {};
        for (const mode of ["skill", "ability", "tool"]) playerNodes[mode] = (await c.node(`QA Player ${mode}`, c.base({ mode, dc: 1 }))).uuid;
        const data = getFixture(); data.playerNode = token.uuid; data.farHeroToken = far.uuid; data.playerNodes = playerNodes;
        await game.settings.set("world", "harvestLiveQA", data);
        await game.scenes.get(c.f.scene).activate(); await game.scenes.get(c.f.scene).view();
        await game.modules.get(MODULE).api.open(token);
        expect(document.querySelector(".harvest-player .harvest-primary"));
        expect(getComputedStyle(document.querySelector(".harvest-player")).getPropertyValue("--harvest-card").trim());
      });
    }
    async player() {
      const c = await context(); const token = await fromUuid(c.f.playerNode);
      expect(token, "The GM must prepare the player UI fixture first");
      await this.test("Player connects to the active GM through socketlib", async () => { expect(game.users.activeGM?.active); expect((await c.authority.request("view", token)).status === "ready"); });
      await this.test("Player can inspect and share a revealed reward from an unowned source", async () => {
        expect(!c.herb.testUserPermission(game.user, "OBSERVER"));
        const snapshot = await c.authority.request("inspect", token, { reference: "item:0" });
        expect(snapshot.item.name === "QA Herb" && !snapshot.item.system.description.value.includes("QA SECRET"));
        const messageId = await c.authority.request("shareReward", token, { reference: "item:0" });
        const shared = game.messages.get(messageId);
        expect(shared && !shared.system.description.includes("QA SECRET"), "Shared chat card leaked secret text to the player");
      });
      await this.test("Players cannot access GM storage, unowned node configuration or GM unlock", async () => {
        await rejects(() => c.store.readHarvest(token), /Only a GM/);
        await rejects(() => c.authority.request("configuration", token)); await rejects(() => c.authority.request("unlock", token));
      });
      await this.test("Player distance checks reject a distant owned token without consuming a harvest", async () => {
        const far = await fromUuid(c.f.farHeroToken); expect(far && far.x === 1400, "Far-token fixture is not positioned correctly");
        await rejects(() => c.authority.request("begin", token, { actorUuid: far.uuid }), /distance|within|closer|away|reach/i);
      });
      await this.test("Player harvest delivers items/currency and runs the player's macro through the GM", async () => {
        const items = count(c.hero, c.herb.name), gp = c.hero.system.currency.gp, macros = c.hero.getFlag("world", "qaMacroCalls") ?? 0;
        const result = await c.attempt(token); expect(!result.warning, result.warning);
        expect(count(c.hero, c.herb.name) === items + 2 && c.hero.system.currency.gp === gp + 2);
        expect(c.hero.getFlag("world", "qaMacroCalls") === macros + 1);
      });
      for (const mode of ["skill", "ability", "tool"]) await this.test(`Player native ${mode} check is verified by the GM and grants rewards`, async () => {
        const target = await fromUuid(c.f.playerNodes[mode]); const before = count(c.hero, c.herb.name);
        const result = await c.attempt(target, 12); expect(!result.warning, result.warning);
        expect(count(c.hero, c.herb.name) === before + 2 && result.harvests >= 1);
      });
      await this.test("Player harvest UI renders actions, previews and character selection", async () => {
        await game.modules.get(MODULE).api.open(token);
        expect(document.querySelector(".harvest-player .harvest-primary"));
        expect(!document.querySelector(".harvest-player [data-action=unlock]"));
      });
    }
    async persistence() {
      const c = await context();
      await this.test("Progress and inventory persist after a full browser reload", async () => {
        const token = await fromUuid(c.f.persistence); expect(token, "Run the GM suite before checking persistence");
        expect((await c.store.readHarvest(token)).state.harvests === 1);
        expect(count(c.hero, c.herb.name) >= c.f.persistedQuantity);
      });
    }
    async nameplates() {
      const c = await context();
      await this.test("Optional Token Nameplates renders a harvest status without breaking native plates", async () => {
        expect(game.modules.get("token-nameplates")?.active, "Enable Token Nameplates in this QA world and reload first");
        const token = await fromUuid(c.f.playerNode); const flags = token.object.getNameplateFlags();
        const plate = flags.nameplates.find(p => p.id === `${MODULE}-status`); expect(plate?.value, "Harvest status plate was not registered");
        await game.settings.set(MODULE, "harvestReadyLabel", "QA Ready");
        expect(token.object.getNameplateFlags().nameplates.some(p => p.id === `${MODULE}-status` && p.value === "QA Ready"));
        await game.settings.set(MODULE, "harvestReadyLabel", "Harvestable");
      });
    }
  }
  await new LiveReport().render({ force: true });
});
