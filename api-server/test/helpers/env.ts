/**
 * What src/config.ts needs to load, with hosts that do not exist. Import this first: a test then runs without a .env,
 * and never with the values of a real one.
 */
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";
