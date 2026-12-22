/** Takes a current database back to schema v37. */
export const UNDO_V38 = `
ALTER TABLE origins DROP COLUMN desktop_session;
`;
