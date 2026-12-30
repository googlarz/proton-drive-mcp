import { validateRemotePath } from "./utils/validation.js";

// Prompts are plain instructions for the model. They may name tools that ship in
// the same release. `requires` lists the tools a prompt tells the model to call; the server
// hides a prompt when any of them is outside the active tool tier.
export const PROMPTS = [
  {
    name: "organise-folder",
    title: "Organise a Drive folder",
    description: "Survey a Proton Drive folder and propose a cleaner structure, applying it only after you approve.",
    requires: ["drive_tree", "drive_usage", "drive_bulk_move", "drive_trash"],
    arguments: [{ name: "path", description: "Absolute Drive path of the folder, e.g. /my-files/Documents.", required: true }],
  },
  {
    name: "find-files",
    title: "Find files in Drive",
    description: "Locate files in Proton Drive from a plain-language description.",
    requires: ["drive_search"],
    arguments: [{ name: "description", description: "What you are looking for, e.g. 'the 2024 tax PDF from my accountant'.", required: true }],
  },
  {
    name: "storage-audit",
    title: "Audit Drive storage",
    description: "Find what uses your Proton Drive space: biggest items, duplicates and trash, with a short action list.",
    requires: ["drive_usage", "drive_find_duplicates", "drive_list_trash"],
    arguments: [],
  },
  {
    name: "sharing-audit",
    title: "Audit Drive sharing",
    description: "Review what is shared from your Proton Drive and explain the risks.",
    requires: ["drive_sharing_audit"],
    arguments: [],
  },
  {
    name: "drive-checkup",
    title: "Drive checkup",
    description: "Give a Proton Drive folder a health checkup: duplicates, empty folders, risky sharing and trash, with an offer to clean up that can be undone.",
    requires: ["drive_checkup", "drive_cleanup", "drive_undo"],
    arguments: [{ name: "path", description: "Absolute Drive path of the folder, e.g. /my-files/Documents.", required: true }],
  },
] as const;

const TEXTS: Record<string, (a: Record<string, string>, o: { undoOff?: boolean }) => string> = {
  "organise-folder": (a) => {
    const path = validateRemotePath(a.path);
    if (path === "/") throw new Error("path must be a folder such as /my-files, not '/'");
    return `Help me organise my Proton Drive folder ${path}.
1. Survey it with drive_tree and drive_usage. Do not change anything yet.
2. Propose a clearer folder structure and explain the reasoning briefly.
3. Show the concrete plan by calling drive_bulk_move WITHOUT confirmed, so it is a dry run, and present the result to me.
4. Wait for my explicit OK, then apply only what I approved. The server asks me again to approve the exact list; if I decline, stop and do not retry.
Never permanently delete anything; use drive_trash (reversible) if something must go, and ask first.`;
  },
  "find-files": (a) => {
    const description = a.description;
    if (!description.trim()) throw new Error("description must not be empty");
    if (description.length > 500) throw new Error("description must be 500 characters or fewer");
    return `Find files in my Proton Drive matching this description: ${description}
Use drive_search with the most selective name, extension and date filters the description suggests. If there are too many or no results, refine the filters and search again rather than guessing. Report the paths of the best matches with size and modified date, and say how confident you are.`;
  },
  "storage-audit": () => `Audit my Proton Drive storage.
Use drive_usage to find the largest folders and files, drive_find_duplicates to find redundant copies, and drive_list_trash to see what the trash holds. Finish with a short prioritised action list with estimated space saved. Do not delete or move anything; propose only.`,
  "sharing-audit": () => `Audit what I share from Proton Drive.
Use drive_sharing_audit to list shared folders, members, pending invitations and public links. Explain the risks in plain language (for example public links without a password, editors who no longer need access, stale invitations) and suggest what to tighten. Do not revoke anything without my explicit OK.`,
  "drive-checkup": (a, { undoOff }) => {
    const path = validateRemotePath(a.path);
    if (path === "/") throw new Error("path must be a folder such as /my-files, not '/'");
    return `Give my Proton Drive folder ${path} a checkup.
1. Call drive_checkup for that path and summarise the result in plain language: the score, what matters most, and what each finding means. Say if the scan was incomplete.
2. If it lists duplicates or empty folders, offer drive_cleanup for them. Everything it removes goes to the trash${undoOff ? "; undo is switched off, so restoring is done in the Proton Drive app" : " and can be undone"}. Show me the plan first; the server asks me to approve the exact list itself.
${undoOff ? "" : "3. Mention that drive_undo puts back what drive_cleanup (or an earlier trash, move or rename) changed, while the items are still in the trash.\n"}Sharing risks and large old files are for me to decide: describe them, change nothing.`;
  },
};

export function getPromptText(name: string, args: Record<string, unknown>, options: { undoOff?: boolean } = {}): string | undefined {
  const def = PROMPTS.find((p) => p.name === name);
  if (!def) return undefined;
  const allowed = new Set<string>(def.arguments.map((x) => x.name));
  for (const k of Object.keys(args)) if (!allowed.has(k)) throw new Error(`Unknown argument '${k}'. Allowed: ${[...allowed].join(", ") || "(none)"}.`);
  for (const x of def.arguments) if (x.required && typeof args[x.name] !== "string") throw new Error(`Missing required argument '${x.name}' (string).`);
  return TEXTS[name](args as Record<string, string>, options);
}
