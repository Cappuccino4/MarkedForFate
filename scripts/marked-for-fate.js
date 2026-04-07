/**
 * marked-for-fate.js — Foundry V13 build 351 / dnd5e 5.2.x
 *
 * Fate Link:
 * - Spend E Essence (cap = 20% of MAX Essence, not current).
 * - Allocate E between:
 *    diceAlloc -> extra dice = (1 + diceAlloc)d6
 *    ripple slots = E - diceAlloc
 * - When the PRIMARY target takes damage/healing (HP value changes),
 *   a GM-only chat card appears with an "Apply Extra" button.
 * - Clicking "Apply Extra" applies ONLY the extra amount to:
 *   - the primary token
 *   - each selected ripple token
 * - Duration: until end of caster’s next turn (combat-aware cleanup)
 *
 * IMPORTANT:
 * - module.json MUST include: "socket": true
 * - Icons:
 *     modules/marked-for-fate/assets/primary.webp
 *     modules/marked-for-fate/assets/secondary.webp
 *
 * Macro:
 *   game.modules.get("marked-for-fate")?.api?.fateLink?.();
 */

const MODULE_ID = "marked-for-fate";
const SOCKET = `module.${MODULE_ID}`;
console.log(`${MODULE_ID} | Script loaded`);

const CONFIG = {
  essenceItemName: "Essence",
  primaryIcon: `modules/${MODULE_ID}/assets/primary.webp`,
  secondaryIcon: `modules/${MODULE_ID}/assets/secondary.webp`,

  // Prevent stacking confusion: recasting overwrites caster’s existing links
  oneActivePerCaster: true,

  // Token candidate list for ripple selection
  excludeDeadTokens: false,

  // VFX: Token Magic FX glow on primary target
  primaryGlow: {
    filterType: "glow",
    filterId: "mff-primary-glow",
    outerStrength: 4,
    innerStrength: 0,
    color: 0xFFD700,
    quality: 0.5,
    padding: 10,
    animated: {
      color: {
        active: true,
        loopDuration: 3000,
        animType: "colorOscillation",
        val1: 0xFFD700,
        val2: 0x8B5CF6
      }
    }
  },

  // VFX: Sequencer persistent chain between primary ↔ secondaries (JB2A path)
  chainFile: "jb2a.chain_lightning.primary.blue"
};

// ------------------ Internal update guard ------------------
function internalOptions() {
  return { [MODULE_ID]: { internal: true } };
}
function isInternalUpdate(options) {
  return options?.[MODULE_ID]?.internal === true;
}

// ------------------ Socket helpers ------------------
function gmIsOnline() {
  return game.users.some(u => u.active && u.isGM);
}
function sendToGM(payload) {
  if (!gmIsOnline()) {
    ui.notifications.error("No active GM online.");
    return;
  }
  game.socket.emit(SOCKET, payload);
}

// ------------------ dnd5e HP helpers ------------------
function getHP(actor) {
  return foundry.utils.getProperty(actor, "system.attributes.hp.value");
}
function getHPMax(actor) {
  return foundry.utils.getProperty(actor, "system.attributes.hp.max");
}

// ------------------ Essence (Class Feature uses.spent/max) ------------------
function findEssenceItem(actor) {
  if (!actor) return null;
  const n = CONFIG.essenceItemName.toLowerCase();
  return actor.items.find(i => (i.name ?? "").toLowerCase() === n) ?? null;
}

function getEssenceUses(item) {
  if (!item) return { max: 0, spent: 0, available: 0 };
  const spent = Number(foundry.utils.getProperty(item, "system.uses.spent")) || 0;
  const max = Number(foundry.utils.getProperty(item, "system.uses.max")) || 0;
  return { max, spent, available: Math.max(0, max - spent) };
}

function capFromMax(maxEssence) {
  return Math.max(0, Math.floor(maxEssence * 0.2));
}

async function spendEssence(actor, spend) {
  const item = findEssenceItem(actor);
  if (!item) throw new Error(`No item named "${CONFIG.essenceItemName}" found on "${actor.name}".`);

  const { max, spent, available } = getEssenceUses(item);
  if (!max) throw new Error(`Essence item "${item.name}" has no Uses max.`);
  if (spend > available) throw new Error(`Not enough Essence. Available: ${available}.`);

  await item.update({ "system.uses.spent": spent + spend }, internalOptions());
}

// ------------------ Token candidate list ------------------
function getSceneTokenCandidates({ excludeTokenIds = [] } = {}) {
  const tokens = canvas.tokens?.placeables ?? [];
  const exclude = new Set(excludeTokenIds);

  let cands = tokens.filter(t => t?.actor && !exclude.has(t.id));

  if (CONFIG.excludeDeadTokens) {
    cands = cands.filter(t => {
      const hp = getHP(t.actor);
      return !Number.isFinite(hp) || hp > 0;
    });
  }

  cands.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
  return cands;
}

// ------------------ VFX helpers (Token Magic FX + Sequencer) ------------------
const VFX_CHAIN_ORIGIN_PREFIX = `${MODULE_ID}.chain`;

async function applyFateVFX(primaryToken, secondaryTokens, castId) {
  // Primary glow via Token Magic FX
  if (typeof TokenMagic !== "undefined") {
    try {
      await TokenMagic.addFilters(primaryToken, [{ ...CONFIG.primaryGlow }]);
    } catch (e) {
      console.warn(`${MODULE_ID} | TMFX glow failed:`, e);
    }
  }

  // Chain tethers via Sequencer (requires JB2A)
  if (typeof Sequencer !== "undefined" && secondaryTokens.length) {
    try {
      for (const sec of secondaryTokens) {
        new Sequence()
          .effect()
            .file(CONFIG.chainFile)
            .attachTo(primaryToken)
            .stretchTo(sec)
            .persist()
            .origin(`${VFX_CHAIN_ORIGIN_PREFIX}.${castId}`)
            .fadeIn(500)
            .fadeOut(500)
          .play();
      }
    } catch (e) {
      console.warn(`${MODULE_ID} | Sequencer chains failed:`, e);
    }
  }
}

async function removeFateVFX(primaryTokenUuid, castId) {
  // Remove primary glow
  if (typeof TokenMagic !== "undefined" && primaryTokenUuid) {
    try {
      const doc = await fromUuid(primaryTokenUuid);
      const token = doc?.object;
      if (token && TokenMagic.hasFilterId(token, CONFIG.primaryGlow.filterId)) {
        await TokenMagic.deleteFilters(token, CONFIG.primaryGlow.filterId);
      }
    } catch (e) {
      console.warn(`${MODULE_ID} | TMFX glow removal failed:`, e);
    }
  }

  // Remove chain tethers
  if (typeof Sequencer !== "undefined" && castId) {
    try {
      Sequencer.EffectManager.endEffects({ origin: `${VFX_CHAIN_ORIGIN_PREFIX}.${castId}` });
    } catch (e) {
      console.warn(`${MODULE_ID} | Sequencer chain removal failed:`, e);
    }
  }
}

// ------------------ Effect data / expiration ------------------
function makeCastId() {
  return foundry.utils.randomID(16);
}

function getFateLinkPrimary(targetActor) {
  if (!targetActor) return null;
  for (const ef of targetActor.effects) {
    const data = ef.flags?.[MODULE_ID]?.fateLink;
    if (data?.role === "primary") return { effect: ef, data };
  }
  return null;
}

function getAllFateEffects(actor) {
  return actor.effects.filter(ef => ef.flags?.[MODULE_ID]?.fateLink);
}

// End of caster's next turn
function isEffectExpired(data) {
  const combat = game.combat;
  if (!combat?.started) return false;

  const { appliedRound, casterCombatantId } = data;
  if (!casterCombatantId || appliedRound == null) return false;

  const casterTurnIndex = combat.turns.findIndex(t => t.id === casterCombatantId);
  if (casterTurnIndex < 0) return false;

  if (combat.round <= appliedRound) return false;
  return combat.turn > casterTurnIndex;
}

async function clearCasterLinks(casterActorId) {
  // GM-only: remove all effects created by this caster across all actors
  for (const a of game.actors.contents) {
    const fx = a.effects.filter(ef => ef.flags?.[MODULE_ID]?.fateLink?.casterActorId === casterActorId);
    // Remove VFX before deleting the ActiveEffects
    for (const ef of fx) {
      const d = ef.flags?.[MODULE_ID]?.fateLink;
      if (d?.role === "primary") await removeFateVFX(d.primaryTokenUuid, d.castId);
    }
    if (fx.length) await a.deleteEmbeddedDocuments("ActiveEffect", fx.map(e => e.id), internalOptions());
  }
}

async function applyPrimaryAndSecondaryEffectsGM({
  casterActor,
  casterToken,
  primaryToken,
  spend,
  diceAlloc,
  rippleTokens
}) {
  const diceAllocClamped = Math.max(0, Math.min(Number(diceAlloc) || 0, spend));
  const diceCount = 1 + diceAllocClamped;
  const rippleCount = Math.max(0, spend - diceAllocClamped);

  const chosenRippleTokens = (rippleTokens ?? []).slice(0, rippleCount);
  const rippleTokenUuids = chosenRippleTokens.map(t => t.document.uuid);

  const combat = game.combat;
  const casterCombatantId =
    combat?.started ? combat.getCombatantByToken(casterToken.id)?.id : null;

  const appliedRound = combat?.started ? combat.round : null;
  const castId = makeCastId();

  const primaryActor = primaryToken.actor;

  const primaryEffect = {
    name: "Fate Link (Primary)",
    icon: CONFIG.primaryIcon,
    statuses: ["mff-primary"],
    origin: `Actor.${casterActor.id}`,
    disabled: false,
    flags: {
      core: { statusId: "mff-primary" },
      [MODULE_ID]: {
        fateLink: {
          role: "primary",
          castId,
          casterActorId: casterActor.id,
          casterCombatantId,
          appliedRound,
          diceCount,
          // Store TOKEN UUIDs for reliable application even with synthetic/unlinked tokens
          primaryTokenUuid: primaryToken.document.uuid,
          rippleTokenUuids,
          // de-dupe key
          lastWorkflowKey: null
        }
      }
    }
  };

  const secondaryEffectFor = () => ({
    name: "Fate Link (Secondary)",
    icon: CONFIG.secondaryIcon,
    statuses: ["mff-secondary"],
    origin: `Actor.${casterActor.id}`,
    disabled: false,
    flags: {
      core: { statusId: "mff-secondary" },
      [MODULE_ID]: {
        fateLink: {
          role: "secondary",
          castId,
          casterActorId: casterActor.id,
          casterCombatantId,
          appliedRound,
          primaryTokenUuid: primaryToken.document.uuid
        }
      }
    }
  });

  // Primary effect goes on primary actor (token actor)
  await primaryActor.createEmbeddedDocuments("ActiveEffect", [primaryEffect], internalOptions());

  // Secondary effects go on each ripple token's actor
  for (const tok of chosenRippleTokens) {
    await tok.actor.createEmbeddedDocuments("ActiveEffect", [secondaryEffectFor()], internalOptions());
  }

  // Apply VFX: glow on primary, chains to secondaries
  await applyFateVFX(primaryToken, chosenRippleTokens, castId);
}

// ------------------ Rolling / GM apply card ------------------
async function rollExtra(diceCount) {
  return await (new Roll(`${diceCount}d6`)).evaluate({ async: true });
}

function buildCollapsedContent({ primaryName, extra, isHealing, resolution }) {
  const modeText = isHealing ? "healing" : "damage";
  const icon = resolution === "applied"
    ? '<i class="fas fa-check" style="color:#4a4;"></i>'
    : '<i class="fas fa-times" style="color:#a44;"></i>';
  const label = resolution === "applied" ? "Applied" : "Ignored";
  return `
    <div class="mff-card" style="opacity:0.7;">
      <div>${icon} <b>Fate Link — ${label}</b></div>
      <div style="margin-top:4px; font-size:0.9em;"><b>Marked:</b> ${primaryName} | <b>Extra:</b> ${extra} ${modeText}</div>
    </div>
  `;
}

async function postTriggerCardGM({ messageData, roll }) {
  const { primaryName, extra, isHealing, rippleNames } = messageData;
  const modeText = isHealing ? "healing" : "damage";
  const rollHtml = roll ? await roll.render() : "";

  // No extra spam: just one card
  const content = `
    <div class="mff-card">
      <div><b>Fate Link Triggered</b></div>
      <div style="margin-top:4px;"><b>Marked:</b> ${primaryName}</div>
      <div><b>Extra:</b> ${extra} ${modeText}</div>
      <div><b>Ripple:</b> ${rippleNames || "none"}</div>
      <div style="margin-top:8px; display:flex; gap:8px;">
        <button type="button" class="mff-apply"><i class="fas fa-bolt"></i> Apply Extra</button>
        <button type="button" class="mff-ignore"><i class="fas fa-times"></i> Ignore</button>
      </div>
      <div style="margin-top:6px;">${rollHtml}</div>
    </div>
  `;

  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker(),
    content,
    flags: {
      [MODULE_ID]: {
        pendingApply: messageData
      }
    }
  });
}

async function applyExtraToTokensGM({ primaryTokenUuid, rippleTokenUuids, extra, isHealing }) {
  if (!game.user.isGM) return;

  const uuids = [primaryTokenUuid, ...(rippleTokenUuids ?? [])].filter(Boolean);

  const applyToTokenDoc = async (tokenDoc) => {
    const actor = tokenDoc?.actor;
    if (!actor) return;

    const hp = getHP(actor);
    const hpMax = getHPMax(actor);
    if (!Number.isFinite(hp)) return;

    let next = isHealing ? (hp + extra) : (hp - extra);
    if (isHealing && Number.isFinite(hpMax)) next = Math.min(next, hpMax);

    await actor.update({ "system.attributes.hp.value": next }, internalOptions());
  };

  for (const uuid of uuids) {
    const doc = await fromUuid(uuid);
    // fromUuid returns TokenDocument for token UUIDs
    if (doc?.documentName === "Token") await applyToTokenDoc(doc);
  }
}

// ------------------ Chat button wiring (delegation; survives rerenders) ------------------
function getChatRoot(html) {
  if (html instanceof HTMLElement) return html;
  if (html?.[0] instanceof HTMLElement) return html[0];
  return null;
}

Hooks.on("renderChatMessageHTML", (message, html) => {
  const root = getChatRoot(html);
  if (!root) return;

  // Pull pending payload
  const pending = message.flags?.[MODULE_ID]?.pendingApply;
  if (!pending) return;

  // GM-only actions; remove buttons for players
  if (!game.user.isGM) {
    root.querySelectorAll(".mff-apply, .mff-ignore").forEach(b => b.remove());
    return;
  }

  // Prevent double-binding
  if (root.dataset.mffBound === "1") return;
  root.dataset.mffBound = "1";

  root.addEventListener("click", async (ev) => {
    const applyBtn = ev.target.closest?.(".mff-apply");
    const ignoreBtn = ev.target.closest?.(".mff-ignore");
    if (!applyBtn && !ignoreBtn) return;

    // Re-read latest flags so rerenders/updates don’t desync
    const p = message.flags?.[MODULE_ID]?.pendingApply;
    if (!p) return;

    try {
      if (applyBtn) {
        await applyExtraToTokensGM(p);
      }
      const resolution = applyBtn ? "applied" : "ignored";
      const collapsed = buildCollapsedContent({
        primaryName: p.primaryName,
        extra: p.extra,
        isHealing: p.isHealing,
        resolution
      });
      // Clear pending + update content to collapsed state
      await message.update({
        content: collapsed,
        [`flags.${MODULE_ID}.pendingApply`]: null,
        [`flags.${MODULE_ID}.resolved`]: resolution
      }, internalOptions());
    } catch (e) {
      console.error(e);
      ui.notifications.error(e?.message ?? "Fate Link apply failed.");
    }
  });
});

// Some stacks still emit deprecated hook; forward to HTML hook logic
Hooks.on("renderChatMessage", (message, html) => {
  Hooks.callAll("renderChatMessageHTML", message, html?.[0] ?? html);
});

// ------------------ GM Apply (from socket) ------------------
async function gmApplyFateLink(payload) {
  if (!game.user.isGM) return;

  const casterToken = canvas.tokens.get(payload.casterTokenId);
  const primaryToken = canvas.tokens.get(payload.primaryTokenId);

  if (!casterToken?.actor) throw new Error("Caster token/actor not found (GM must be on same scene).");
  if (!primaryToken?.actor) throw new Error("Primary token/actor not found (GM must be on same scene).");

  const casterActor = casterToken.actor;

  const essenceItem = findEssenceItem(casterActor);
  if (!essenceItem) throw new Error(`No "${CONFIG.essenceItemName}" item on ${casterActor.name}.`);

  const { max: essenceMax, available } = getEssenceUses(essenceItem);
  const cap = capFromMax(essenceMax);
  const allowedSpend = Math.min(cap, available);

  const spend = Number(payload.spend);
  const diceAlloc = Number(payload.diceAlloc);

  if (!Number.isFinite(spend) || spend < 0) throw new Error("Invalid Essence spend.");
  if (spend > allowedSpend) throw new Error(`Spend exceeds allowed amount (${allowedSpend}).`);

  const rippleTokens = (payload.rippleTokenIds ?? [])
    .map(id => canvas.tokens.get(id))
    .filter(t => t?.actor);

  if (CONFIG.oneActivePerCaster) await clearCasterLinks(casterActor.id);

  if (spend > 0) await spendEssence(casterActor, spend);

  await applyPrimaryAndSecondaryEffectsGM({
    casterActor,
    casterToken,
    primaryToken,
    spend,
    diceAlloc,
    rippleTokens
  });
}

// ------------------ Player Macro Entry ------------------
async function fateLink() {
  const casterToken = canvas.tokens.controlled?.[0];
  if (!casterToken) return ui.notifications.error("Select your caster token first.");

  const casterActor = casterToken.actor;
  if (!casterActor) return ui.notifications.error("Caster token has no actor.");

  const targets = Array.from(game.user.targets ?? []);
  if (!targets.length) return ui.notifications.error("Target a creature to mark (primary).");

  const primaryToken = targets[0];
  if (!primaryToken?.actor) return ui.notifications.error("Primary target has no actor.");

  const essenceItem = findEssenceItem(casterActor);
  let essenceMax = 0, essenceSpent = 0, essenceAvailable = 0, cap = 0, allowedSpend = 0;
  if (essenceItem) {
    ({ max: essenceMax, spent: essenceSpent, available: essenceAvailable } = getEssenceUses(essenceItem));
    cap = capFromMax(essenceMax);
    allowedSpend = Math.min(cap, essenceAvailable);
  }

  const candidates = getSceneTokenCandidates({ excludeTokenIds: [casterToken.id, primaryToken.id] });

  const candidatesHtml = candidates.length
    ? candidates.map((t, idx) => `
      <label style="display:flex; gap:8px; align-items:center; margin:2px 0;">
        <input type="checkbox" class="mff-ripple" data-idx="${idx}" />
        <img src="${t.document.texture.src}" style="width:18px; height:18px; border-radius:3px;" />
        <span>${t.name}</span>
      </label>
    `).join("")
    : `<em>No other tokens found on the scene.</em>`;

  const content = `
    <div style="display:flex; flex-direction:column; gap:10px;">
      <div style="border:1px solid #444; padding:8px; border-radius:8px;">
        <div><b>Essence</b> ${essenceItem ? `(${essenceItem.name})` : "(not found — base 1d6 only)"}</div>
        <div>Max: <b>${essenceMax}</b> | Spent: <b>${essenceSpent}</b> | Available: <b>${essenceAvailable}</b></div>
        <div>20% Cap (of max): <b>${cap}</b> | You may spend now: <b>${allowedSpend}</b></div>
      </div>

      <div style="border:1px solid #444; padding:8px; border-radius:8px;">
        <div>Marked target: <b>${primaryToken.name}</b></div>
      </div>

      <div style="border:1px solid #444; padding:8px; border-radius:8px;">
        <div class="form-group" style="margin-bottom:8px;">
          <label><b>Essence to spend (E)</b> <span style="opacity:.7;">0 = base 1d6 only</span></label>
          <input id="mff-spend" type="number" min="0" max="${allowedSpend}" value="0" style="width:110px;" />
        </div>

        <div class="form-group">
          <label><b>Allocate to extra dice</b> (0..E)</label>
          <input id="mff-diceAlloc" type="number" min="0" max="1" value="0" style="width:110px;" />
          <div style="opacity:.85; margin-top:4px;">
            Extra roll per trigger = <b>(1 + diceAlloc)d6</b><br/>
            Ripple slots = <b>(E - diceAlloc)</b>
          </div>
        </div>
      </div>

      <div style="border:1px solid #444; padding:8px; border-radius:8px;">
        <div style="display:flex; align-items:center; justify-content:space-between;">
          <div><b>Pick ripple targets</b></div>
          <div style="opacity:.85;" id="mff-rippleLimitText"></div>
        </div>
        <div style="max-height:200px; overflow:auto; margin-top:6px;">
          ${candidatesHtml}
        </div>
      </div>
    </div>
  `;

  new Dialog({
    title: "Fate Link",
    content,
    buttons: {
      apply: {
        label: "Apply",
        callback: (html) => {
          const spend = Number(html.find("#mff-spend").val());
          let diceAlloc = Number(html.find("#mff-diceAlloc").val());

          if (!Number.isFinite(spend) || spend < 0 || spend > allowedSpend) {
            ui.notifications.error(`Spend must be 0..${allowedSpend}.`);
            return;
          }

          diceAlloc = Math.max(0, Math.min(diceAlloc, spend));
          const rippleCount = spend - diceAlloc;

          const chosenTokens = [];
          html.find(".mff-ripple:checked").each((_, el) => {
            const idx = Number(el.dataset.idx);
            const tok = candidates[idx];
            if (tok?.actor) chosenTokens.push(tok);
          });

          const rippleTokens = chosenTokens.slice(0, rippleCount);

          const data = {
            casterTokenId: casterToken.id,
            primaryTokenId: primaryToken.id,
            spend,
            diceAlloc,
            rippleTokenIds: rippleTokens.map(t => t.id)
          };

          if (game.user.isGM) {
            gmApplyFateLink(data).catch(e => ui.notifications.error(e?.message ?? "Failed."));
          } else {
            sendToGM({ type: "APPLY_FATE_LINK", data });
          }
        }
      },
      cancel: { label: "Cancel" }
    },
    default: "apply",
    render: (html) => {
      const spendEl = html.find("#mff-spend");
      const diceEl = html.find("#mff-diceAlloc");
      const limitText = html.find("#mff-rippleLimitText");

      const updateLimits = () => {
        const s = Math.max(0, Number(spendEl.val()) || 0);
        diceEl.attr("max", String(s));
        const d = Math.max(0, Math.min(Number(diceEl.val()) || 0, s));
        diceEl.val(String(d));
        limitText.text(s === 0 ? "Base 1d6 (no ripple)" : `Ripple slots: ${s - d}`);
      };

      spendEl.on("input", updateLimits);
      diceEl.on("input", updateLimits);
      updateLimits();
    }
  }).render(true);
}

// ------------------ Trigger: GM-only, creates GM apply card ------------------
Hooks.on("preUpdateActor", async (actor, changes, options) => {
  if (!game.user.isGM) return;
  if (isInternalUpdate(options)) return;

  const newHP = foundry.utils.getProperty(changes, "system.attributes.hp.value");
  if (newHP === undefined || newHP === null) return;

  const oldHP = getHP(actor);
  if (!Number.isFinite(oldHP) || !Number.isFinite(newHP)) return;

  const delta = newHP - oldHP;
  if (delta === 0) return;

  const fate = getFateLinkPrimary(actor);
  if (!fate) return;

  const { effect, data } = fate;

  if (isEffectExpired(data)) {
    await removeFateVFX(data.primaryTokenUuid, data.castId);
    await effect.delete(internalOptions());
    return;
  }

  // De-dupe: midi-qol/workflows can cause multiple HP updates
  const workflowKey =
    options?.midiqol?.workflowId ||
    options?.workflowId ||
    options?.dnd5e?.itemId ||
    `${oldHP}->${newHP}`;

  if (data.lastWorkflowKey === workflowKey) return;
  await effect.update({ [`flags.${MODULE_ID}.fateLink.lastWorkflowKey`]: workflowKey }, internalOptions());

  const isHealing = delta > 0;

  const diceCount = Number(data.diceCount ?? 1);
  const roll = await rollExtra(diceCount);
  const extra = roll.total;

  const primaryTokenUuid = data.primaryTokenUuid;
  const rippleTokenUuids = Array.isArray(data.rippleTokenUuids) ? data.rippleTokenUuids : [];

  // Nice names for the card (no extra spam beyond the card)
  const primaryName = (() => {
    const doc = primaryTokenUuid ? fromUuidSync(primaryTokenUuid) : null;
    return doc?.name ?? actor.name;
  })();

  const rippleNames = await (async () => {
    const names = [];
    for (const u of rippleTokenUuids) {
      const d = await fromUuid(u);
      if (d?.name) names.push(d.name);
    }
    return names.join(", ");
  })();

  await postTriggerCardGM({
    messageData: {
      primaryTokenUuid,
      rippleTokenUuids,
      primaryName,
      rippleNames,
      extra,
      isHealing
    },
    roll
  });
});

// Cleanup sweep on combat updates
Hooks.on("updateCombat", async (combat, changes, options) => {
  if (!game.user.isGM) return;
  if (!combat?.started) return;
  if (isInternalUpdate(options)) return;

  for (const actor of game.actors.contents) {
    for (const ef of getAllFateEffects(actor)) {
      const data = ef.flags?.[MODULE_ID]?.fateLink;
      if (data && isEffectExpired(data)) {
        if (data.role === "primary") await removeFateVFX(data.primaryTokenUuid, data.castId);
        await ef.delete(internalOptions());
      }
    }
  }
});

// ------------------ API exposure (init — earliest safe moment) ------------------
Hooks.once("init", () => {
  const mod = game.modules.get(MODULE_ID);
  if (!mod) {
    console.error(`${MODULE_ID} | game.modules.get("${MODULE_ID}") returned falsy during init!`);
    return;
  }
  mod.api = { fateLink };
  console.log(`${MODULE_ID} | API registered (init hook)`);
});

// ------------------ Socket registration (ready — socket available) ------------------
Hooks.once("ready", () => {
  // Re-affirm API in case init assignment was lost
  const mod = game.modules.get(MODULE_ID);
  if (mod && !mod.api?.fateLink) {
    mod.api = { fateLink };
    console.warn(`${MODULE_ID} | API re-registered during ready hook`);
  }

  game.socket.on(SOCKET, async (payload) => {
    if (!game.user.isGM) return;
    if (payload?.type !== "APPLY_FATE_LINK") return;

    try {
      await gmApplyFateLink(payload.data);
    } catch (e) {
      console.error(e);
      ui.notifications.error(e?.message ?? "Fate Link failed.");
    }
  });

  console.log(`${MODULE_ID} | Socket registered, module fully ready`);
});
