import { and, desc, eq, isNull } from "ponder";
import { burnedToken } from "ponder:schema";
import type { IndexingContext } from "./canvas-state.js";

/**
 * Links the Normies a commitment burned to it. Both canvases burn them right before they emit BurnCommitted, so they
 * are the transaction's latest burns no earlier commitment has claimed: one transaction can hold several.
 */
export async function claimBurnedTokens(
  context: IndexingContext,
  commitmentId: string,
  tokenCount: number,
  txHash: `0x${string}`,
): Promise<void> {
  const burned = await context.db.sql
    .select({ tokenId: burnedToken.tokenId })
    .from(burnedToken)
    .where(and(eq(burnedToken.txHash, txHash), isNull(burnedToken.commitmentId)))
    .orderBy(desc(burnedToken.logIndex))
    .limit(tokenCount);
  for (const { tokenId } of burned) await context.db.update(burnedToken, { tokenId }).set({ commitmentId });
}
