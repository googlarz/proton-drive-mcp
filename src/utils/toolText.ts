// Tool texts follow what this server can actually do: tier, readonly mode, approval mode and the undo record.

interface Def {
  name: string;
  description: string;
  inputSchema: { properties: Record<string, unknown> };
}

export interface ToolTextContext {
  readonly: boolean;
  humanApproval: boolean;
  undoOff: boolean;
}

const without = (d: Def, text: string): Def => ({ ...d, description: d.description.replace(text, "") });

/** In readonly mode the 'remove' download strategy is refused, so it is not offered. */
function dropRemove(d: Def): Def {
  const properties = Object.fromEntries(Object.entries(d.inputSchema.properties).map(([key, value]) => {
    const p = value as { enum?: string[]; description?: string };
    if (!p.enum?.includes("remove")) return [key, value];
    return [key, { ...p, enum: p.enum.filter((v) => v !== "remove"), description: p.description?.replace(/ 'remove' deletes[^.]*\./, "") }];
  }));
  // Also the sentence saying when approval is needed: it is only ever needed for 'remove'.
  const description = d.description.replace(/ (Requires confirmed=true|The server asks the user)[^]*'remove'[^]*$/, "");
  return { ...d, description, inputSchema: { ...d.inputSchema, properties } };
}

export function fitToolTexts<T extends Def>(defs: T[], c: ToolTextContext): T[] {
  const names = new Set(defs.map((d) => d.name));
  return defs.map((def) => {
    let d: Def = def;
    if (d.name === "drive_upload" && !names.has("drive_write_file")) d = without(d, " To write text directly use drive_write_file.");
    if (d.name === "drive_share_status" && !names.has("drive_share_invite")) d = without(d, "Call before drive_share_invite (avoid duplicates) and drive_share_revoke (confirm the email). ");
    if (c.readonly && (d.name === "drive_download" || d.name === "photos_download")) d = dropRemove(d);
    if (c.undoOff && d.name === "drive_cleanup") d = { ...d, description: d.description.replace("nothing is deleted and drive_undo restores them", "nothing is deleted, they go to the trash (undo is switched off: restore them in the Proton Drive app)") };
    if (!c.humanApproval && d.name === "drive_undo") d = { ...d, description: d.description.replace("apply (always asks the user first)", "apply (asks the user first if the client can, else applies directly)") };
    return d as T;
  });
}
