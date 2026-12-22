/** Takes a current database back to schema v35. */
export const UNDO_V36 = `
ALTER TABLE origins DROP COLUMN desktop_session;
`;
