// A MakeCode project between its folder and the open editor. The folder is the truth: what the person changes in the
// editor is written there, and a change made there (an agent's, another editor's) is loaded into the editor. Nothing is
// ever written over a change not seen yet: when both changed, writing stops until the person says which to keep.
//
// No page and no Pi here: the files and the editor come as functions (`blocks-view.tsx` gives the real ones).

/** The project's files by name. */
export type ProjectText = Readonly<Record<string, string>>;

/** One folder's files, as the person reaches them. */
export type ProjectFiles = {
	/** When `name` changed last and its size; `undefined` when it isn't there. */
	stamp(name: string): Promise<string | undefined>;
	read(name: string): Promise<string>;
	write(name: string, text: string): Promise<void>;
};

export type SyncState =
	| { readonly kind: "loading" }
	| { readonly kind: "saved" }
	| { readonly kind: "saving" }
	/** Changed on disk and here: `keepMine` or `takeTheirs` goes on. */
	| { readonly kind: "conflict" }
	| { readonly kind: "failed"; readonly error: string };

/** A name of the project's own folder: no path, none of the editor's own records (`_history`). */
const OWN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const CONFIG = "pxt.json";
const CODE = "main.ts";
const BLOCKS = "main.blocks";

export class BlocksSync {
	readonly #files: ProjectFiles;
	readonly #show: (text: ProjectText) => void;
	readonly #changed: (state: SyncState) => void;
	/** The files as last read or written, and their stamps then. */
	#disk = new Map<string, string>();
	#stamps = new Map<string, string | undefined>();
	/** The project as the editor settled on it after a load: it tidies files by itself, which is no change of a person's. */
	#settled: ProjectText | undefined;
	#mine: ProjectText | undefined;
	#state: SyncState = { kind: "loading" };
	/** One thing at a time: a check never runs between a write's look and its write. */
	#turn: Promise<void> = Promise.resolve();

	constructor(files: ProjectFiles, show: (text: ProjectText) => void, changed: (state: SyncState) => void) {
		this.#files = files;
		this.#show = show;
		this.#changed = changed;
	}

	/** Reads the folder and shows it. */
	open(): Promise<void> {
		return this.#next(() => this.#load());
	}

	/** Looks whether the folder changed; loads it when it did and nothing here waits to be written. */
	check(): Promise<void> {
		return this.#next(async () => {
			if (this.#state.kind === "conflict" || !(await this.#moved())) return;
			if (this.#mine === undefined) await this.#load();
			else this.#say({ kind: "conflict" });
		});
	}

	/** The editor's project while it still arranges what it loaded: how "unchanged" looks from now on. */
	settle(text: ProjectText): void {
		this.#settled = text;
	}

	/** The project as the person has it now: written to the folder, only the files that differ. */
	edited(text: ProjectText): Promise<void> {
		if (this.#settled !== undefined && same(text, this.#settled)) return Promise.resolve();
		this.#settled = undefined;
		this.#mine = text;
		return this.#next(async () => {
			if (this.#mine === undefined || this.#state.kind === "conflict") return;
			if (await this.#moved()) this.#say({ kind: "conflict" });
			else await this.#write();
		});
	}

	keepMine(): Promise<void> {
		return this.#next(async () => {
			await this.#look();
			await this.#write();
		});
	}

	takeTheirs(): Promise<void> {
		return this.#next(() => this.#load());
	}

	#next(job: () => Promise<void>): Promise<void> {
		this.#turn = this.#turn.then(job).catch((error: unknown) => {
			this.#say({ kind: "failed", error: error instanceof Error ? error.message : String(error) });
		});
		return this.#turn;
	}

	#say(state: SyncState): void {
		if (state.kind === this.#state.kind && state.kind !== "failed") return;
		this.#state = state;
		this.#changed(state);
	}

	/** Reads every file of the project and its stamp, as the folder has them now. */
	async #look(): Promise<void> {
		const disk = new Map<string, string>();
		const stamps = new Map<string, string | undefined>();
		const take = async (name: string) => {
			const stamp = await this.#files.stamp(name);
			stamps.set(name, stamp);
			if (stamp !== undefined) disk.set(name, await this.#files.read(name));
		};
		await take(CONFIG);
		const config = disk.get(CONFIG);
		if (config === undefined) throw new Error("There is no pxt.json beside this file: it is no MakeCode project.");
		const named: unknown = (JSON.parse(config) as { files?: unknown }).files;
		const names = new Set([CODE, BLOCKS, ...(Array.isArray(named) ? named : [])]);
		names.delete(CONFIG);
		for (const name of names) if (typeof name === "string" && OWN.test(name)) await take(name);
		this.#disk = disk;
		this.#stamps = stamps;
	}

	async #load(): Promise<void> {
		await this.#look();
		this.#mine = undefined;
		this.#settled = undefined;
		const text: Record<string, string> = Object.fromEntries(this.#disk);
		text[CODE] ??= "";
		// Code changed without the editor: the blocks beside it are old. Empty ones are made anew from the code.
		if (timeOf(this.#stamps.get(CODE)) > timeOf(this.#stamps.get(BLOCKS))) text[BLOCKS] = "";
		text[BLOCKS] ??= "";
		this.#show(text);
		this.#say({ kind: "saved" });
	}

	/** Whether a file of the project is another than the one last read or written. */
	async #moved(): Promise<boolean> {
		for (const [name, stamp] of this.#stamps) {
			const now = await this.#files.stamp(name);
			if (now === stamp) continue;
			const text = now === undefined ? undefined : await this.#files.read(name);
			if (text !== this.#disk.get(name)) return true;
			this.#stamps.set(name, now);
		}
		return false;
	}

	async #write(): Promise<void> {
		const mine = this.#mine;
		if (mine === undefined) return;
		const names = Object.keys(mine).filter((name) => OWN.test(name) && mine[name] !== this.#disk.get(name));
		// The blocks last, and with every change of the code: newer code than blocks means changed without them (`#load`).
		if (names.includes(CODE) && !names.includes(BLOCKS) && mine[BLOCKS] !== undefined) names.push(BLOCKS);
		names.sort((a, b) => Number(a === BLOCKS) - Number(b === BLOCKS));
		if (names.length > 0) this.#say({ kind: "saving" });
		for (const name of names) {
			await this.#files.write(name, mine[name]!);
			this.#disk.set(name, mine[name]!);
			this.#stamps.set(name, await this.#files.stamp(name));
		}
		if (this.#mine === mine) this.#mine = undefined;
		this.#say({ kind: "saved" });
	}
}

/** A stamp's time (`<ms>:<size>`); 0 for a file that isn't there. */
function timeOf(stamp: string | undefined): number {
	return stamp === undefined ? 0 : Number(stamp.split(":")[0]);
}

function same(a: ProjectText, b: ProjectText): boolean {
	const names = (text: ProjectText) => Object.keys(text).filter((name) => OWN.test(name));
	return names(a).length === names(b).length && names(a).every((name) => a[name] === b[name]);
}
