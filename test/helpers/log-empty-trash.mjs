// Preloaded into a test server: records what DriveService.emptyTrash was given, which decides the CLI call's time limit.
import { appendFileSync } from "node:fs";
import { DriveService } from "../../dist/services/drive.js";

const real = DriveService.prototype.emptyTrash;
DriveService.prototype.emptyTrash = function (items) {
  appendFileSync(process.env.TEST_EMPTY_TRASH_LOG, JSON.stringify(items ?? null) + "\n");
  return real.call(this, items);
};
