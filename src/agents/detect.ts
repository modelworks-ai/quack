/**
 * Small binary-detection helpers shared by agents.
 *
 * @module
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";

/** Detect whether a binary is on PATH. */
export function hasBinary(bin: string): boolean {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const result = spawnSync(cmd, [bin], { stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** Check if a file exists and is executable at a specific path. */
export function hasBinaryAt(binPath: string): boolean {
  try {
    fs.accessSync(binPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}