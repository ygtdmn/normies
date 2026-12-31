/** ABI of the NormiesPersona views the API and the persona scripts call. */
export const PERSONA_ABI = [
    {
        type: "function",
        name: "personaJSON",
        stateMutability: "view",
        inputs: [
            { name: "tokenId", type: "uint256" },
            { name: "transformationCount", type: "uint256" },
        ],
        outputs: [{ name: "", type: "string" }],
    },
    {
        type: "function",
        name: "identityOf",
        stateMutability: "view",
        inputs: [{ name: "tokenId", type: "uint256" }],
        outputs: [
            { name: "name", type: "string" },
            { name: "agentType", type: "string" },
        ],
    },
    {
        type: "function",
        name: "generator",
        stateMutability: "view",
        inputs: [],
        outputs: [{ name: "", type: "address" }],
    },
    {
        type: "function",
        name: "owner",
        stateMutability: "view",
        inputs: [],
        outputs: [{ name: "", type: "address" }],
    },
] as const;

/**
 * transformationCount meaning "no transform events indexed": the chain then uses customized ? 1 : 0, the same fallback
 * the TypeScript generator applies to an empty history.
 */
export const COUNT_FALLBACK = (1n << 256n) - 1n;

/** The count to pass for a token with `indexed` transform events (the history the API already reads). */
export function chainTransformationCount(indexed: number): bigint {
    return indexed > 0 ? BigInt(indexed) : COUNT_FALLBACK;
}
