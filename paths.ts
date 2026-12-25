// Where the plugin keeps what it downloads on This device, and how it finds programs there.
import { homedir } from "node:os";
import path from "node:path";

/** The plugin's data: MicroPython, the MakeCode editor. */
export const DATA_DIR = path.join(homedir(), ".local", "share", "pi-bbc-micro");

/** Finds uv, node and cargo also when the server started without a login shell. */
export const PATH = [
	process.env.PATH ?? "",
	path.join(homedir(), ".local", "bin"),
	path.join(homedir(), ".cargo", "bin"),
	"/opt/homebrew/bin",
	"/usr/local/bin",
	"/usr/bin",
	"/bin",
].join(":");
