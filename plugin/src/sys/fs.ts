// File system helpers shared by the host adapters.
import { statSync } from "node:fs";

/** True if `path` is an existing directory on this computer. */
export function isDir(path: string | undefined): path is string {
	if (!path) return false;
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}
