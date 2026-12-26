// Prints the link that pairs a browser with the dashboard.
//
//   npm run pair              the link(s) to open
//   npm run pair -- --reset   a new token, and every browser is unpaired
//
// The token is a password for the dashboard: it is only ever printed here and
// in the server's own start up log, never sent anywhere.

import { fileURLToPath } from "node:url";
import { config, configDir, demo } from "../config.mts";
import { OwnerAuth, resetOwner } from "./auth.mts";

export function pairingLinks(token: string, port: number, publicHost: string | null): string[] {
  const links = [`http://127.0.0.1:${port}/pair?token=${token}`];
  if (publicHost) links.push(`https://${publicHost}/pair?token=${token}`);
  return links;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (demo) {
    console.log("The demo keeps its token in memory. Open the link the demo server printed when it started.");
    process.exit(0);
  }
  const reset = process.argv.includes("--reset");
  const auth = reset ? resetOwner(configDir) : new OwnerAuth({ dir: configDir });
  const port = Number(process.env.PORT ?? 4600);
  if (reset) console.log("Every browser is unpaired. Pair again with a new link.\n");
  console.log("Open this link in the browser you want to pair:\n");
  for (const link of pairingLinks(auth.token, port, config.publicHost)) console.log(`  ${link}`);
  console.log("\nIn the home screen app, paste the link into the pairing screen instead.");
  console.log("Anyone with this link controls the dashboard. Do not share it.");
}
