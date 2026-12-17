import { startBootReads } from "../boot-reads";
import { initLargeText } from "./large-text";
import { initTheme } from "./runtime";

initTheme();
initLargeText();
startBootReads();
