import { ponder } from "ponder:registry";
import { personaGenerator, personaOverride, personaOverrideEvent } from "ponder:schema";
import { eventMeta } from "./lib/canvas-state.js";

// ──────────────────────────────────────────────
//  On-chain personas (NormiesPersona). Personas themselves are generated on chain and never indexed; what is
//  indexed is the owner's writes: per-token overrides (their SSTORE2 pointers, so every past version stays
//  readable) and the generator NormiesPersona points at.
//
//  Registered only when PONDER_PERSONA_ADDRESS is set (see ponder.config.ts).
// ──────────────────────────────────────────────

if (process.env.PONDER_PERSONA_ADDRESS) {
  ponder.on("NormiesPersona:OverrideSet", async ({ event, context }) => {
    const meta = eventMeta(event);
    const { tokenId, pointer, fieldMask } = event.args;
    await context.db.insert(personaOverrideEvent).values({
      id: `${event.block.number}-${event.log.logIndex}`,
      tokenId,
      kind: "set",
      pointer,
      fieldMask,
      ...meta,
    });
    await context.db
      .insert(personaOverride)
      .values({ tokenId, pointer, fieldMask, cleared: false, ...meta })
      .onConflictDoUpdate({ pointer, fieldMask, cleared: false, ...meta });
  });

  ponder.on("NormiesPersona:OverrideCleared", async ({ event, context }) => {
    const meta = eventMeta(event);
    const { tokenId } = event.args;
    await context.db.insert(personaOverrideEvent).values({
      id: `${event.block.number}-${event.log.logIndex}`,
      tokenId,
      kind: "clear",
      pointer: null,
      fieldMask: 0,
      ...meta,
    });
    await context.db
      .insert(personaOverride)
      .values({ tokenId, pointer: null, fieldMask: 0, cleared: true, ...meta })
      .onConflictDoUpdate({ pointer: null, fieldMask: 0, cleared: true, ...meta });
  });

  ponder.on("NormiesPersona:GeneratorUpdated", async ({ event, context }) => {
    await context.db.insert(personaGenerator).values({
      id: `${event.block.number}-${event.log.logIndex}`,
      previousGenerator: event.args.previousGenerator,
      generator: event.args.newGenerator,
      ...eventMeta(event),
    });
  });
}
