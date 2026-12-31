/** ABI fragments of NormiesPersonaGeneratorV1 and NormiesPersona that the scripts and the API call. */
import { INPUTS_ABI, OVERRIDE_ABI } from "./reference.js";

const inputs = { ...INPUTS_ABI[0], name: "inputs" } as const;
const override = { ...OVERRIDE_ABI[0], name: "personaOverride" } as const;

export const GENERATOR_ABI = [
  {
    type: "function",
    name: "generateJSON",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }, inputs, override],
    outputs: [{ name: "", type: "string" }],
  },
  {
    type: "function",
    name: "tablesHash",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
] as const;

export { COUNT_FALLBACK, PERSONA_ABI } from "../../src/lib/persona-abi.js";
