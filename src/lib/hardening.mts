// What the agent's container is started with, beyond Sandcastle's defaults.
// Running as a normal user is not enough on its own: a setuid program or a
// file capability inside the image would still hand out root's powers.

import { INSTANCE_LABEL, RUN_LABEL, roleLabel } from "./labels.mts";

/**
 * Docker options for a run's sandbox.
 *
 * Every capability is dropped, and no process can gain one (no-new-privileges
 * switches setuid and file capabilities off). CHOWN is put back into the
 * container's set for one reason: Sandcastle itself runs `chown` as root, by
 * `docker exec`, on the folder of each file it mounts. The agent is not root
 * and cannot gain privileges, so it can never use it.
 *
 * The root file system stays writable: agents install tools into their home
 * and write to /tmp, and a read only one breaks that. What they write there is
 * counted by the disk limit (see limits.mts) and goes with the container.
 */
export function sandboxHardening(runId: string): { capDrop: ["ALL"]; runArgs: string[] } {
  return {
    capDrop: ["ALL"],
    runArgs: [
      "--cap-add", "CHOWN",
      "--security-opt", "no-new-privileges",
      // So a cleanup and the disk limit can find the container by run.
      "--label", `${RUN_LABEL}=${runId}`,
      "--label", roleLabel("sandbox"),
      "--label", INSTANCE_LABEL,
    ],
  };
}

/** The `docker ps --filter` values that find a run's sandbox. */
export const sandboxFilters = (runId: string) => [`label=${RUN_LABEL}=${runId}`, `label=${roleLabel("sandbox")}`, `label=${INSTANCE_LABEL}`];
