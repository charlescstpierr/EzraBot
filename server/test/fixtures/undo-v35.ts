import { UNDO_V36 } from './undo-v36.js';

export const UNDO_V35 = `${UNDO_V36}
DROP TABLE IF EXISTS withdrawn_replies;
DROP TABLE IF EXISTS grant_withdrawals;
`;
