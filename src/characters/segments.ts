/** The five parts of a Bot page, in the order of its icon bar. */
export const SEGMENTS = [
  { id: "activity", label: "Activité" },
  { id: "approvals", label: "Approbations" },
  { id: "browser", label: "Navigateur" },
  { id: "routines", label: "Routines" },
  { id: "memory", label: "Mémoire" },
] as const;
export type SegmentId = (typeof SEGMENTS)[number]["id"];
