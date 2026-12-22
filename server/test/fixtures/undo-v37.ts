import { UNDO_V38 } from './undo-v38.js';

export const UNDO_V37 = `${UNDO_V38}
DROP TABLE channel_withheld_replies;
DROP TABLE channel_deliveries;
`;
