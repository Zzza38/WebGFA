import { metadata } from "./database.js";

// Kept apart from p2p.ts so the API can read the switch without loading the signaling server and the launcher settings.

/** Set metadata "p2p_disabled" to "1" to stop browsers sharing files with each other (admin Announcements tab). */
export function p2pDisabled(): boolean {
  return metadata.get("p2p_disabled") === "1";
}
