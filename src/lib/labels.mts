// Every Docker object a run makes carries these, so a cleanup can tell what is
// crewlead's, and whose run it was, without guessing from names.
import { createHash } from "node:crypto";
import { dataDir } from "../config.mts";

export const RUN_LABEL = "crewlead.run";
// Two crewleads can share one Docker (a second project, a test setup). Each
// only knows its own runs, so each may only clean up what it made itself.
export const INSTANCE_KEY = "crewlead.instance";
const INSTANCE_ID = createHash("sha256").update(dataDir).digest("hex").slice(0, 12);
export const INSTANCE_LABEL = `${INSTANCE_KEY}=${INSTANCE_ID}`;
// Two instances can work on the same issue id, and Docker names are global:
// without this in the name, one would stop or replace the other's containers.
export const INSTANCE_TAG = INSTANCE_ID.slice(0, 8);
/** The start of every Docker name a run makes: "<prefix><instance>-<run id>". */
export const runName = (prefix: string, runId: string) => `${prefix}${INSTANCE_TAG}-${runId.toLowerCase()}`;
export const ROLE_KEY = "crewlead.role";
export type Role = "sandbox" | "service" | "egress" | "app-build";
export const roleLabel = (role: Role) => `${ROLE_KEY}=${role}`;
