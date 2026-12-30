/** Stand-in for the indexer's Postgres pool: keeps the statements it is sent. */
export const statements: string[] = [];

class Pool {
    on() {}
    async query(text: string) {
        statements.push(text);
        return { rows: [] };
    }
}

export default { Pool };
