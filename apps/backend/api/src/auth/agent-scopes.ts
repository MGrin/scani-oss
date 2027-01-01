/** What an agent token may do. Apart from the token service, which opens a database. */
export const AGENT_READ_SCOPE = 'portfolio:read';
/** Lists and runs the write tools; every write is logged and undoable (SC-1617). */
export const AGENT_WRITE_SCOPE = 'portfolio:write';
/** Reads the user's bills, and nothing of the portfolio. */
export const BILLS_READ_SCOPE = 'bills:read';
