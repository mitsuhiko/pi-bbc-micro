// A MakeCode project between its folder and the editor (`blocks-sync.ts`), on a folder in memory: what is written, what
// is loaded, and that neither side's change is lost.
import assert from "node:assert/strict";
import { it } from "node:test";
import { BlocksSync, type ProjectText, type SyncState } from "../blocks-sync.ts";

const CONFIG = '{"name":"dice","files":["main.blocks","main.ts"]}';

function folder(files: Record<string, string>) {
	const kept = new Map<string, { text: string; at: number }>();
	let clock = 1000;
	const put = (name: string, text: string) => kept.set(name, { text, at: ++clock });
	for (const [name, text] of Object.entries(files)) put(name, text);
	const shown: ProjectText[] = [];
	const states: SyncState["kind"][] = [];
	const writes: string[] = [];
	const sync = new BlocksSync(
		{
			stamp: async (name) => {
				const file = kept.get(name);
				return file === undefined ? undefined : `${file.at}:${file.text.length}`;
			},
			read: async (name) => kept.get(name)!.text,
			write: async (name, text) => {
				writes.push(name);
				put(name, text);
			},
		},
		(text) => shown.push(text),
		(state) => states.push(state.kind),
	);
	return { sync, put, shown, states, writes, text: (name: string) => kept.get(name)?.text };
}

const START = { "pxt.json": CONFIG, "main.ts": "a", "main.blocks": "<a/>" };

it("shows the folder and writes nothing for the editor's own tidying", async () => {
	const f = folder(START);
	await f.sync.open();
	assert.deepEqual(f.shown, [START]);
	const tidied = { ...START, "pxt.json": `${CONFIG}\n`, _history: "x" };
	f.sync.settle(tidied);
	await f.sync.edited({ ...tidied, _history: "y" });
	assert.deepEqual(f.writes, []);
});

it("writes a person's change, the blocks last, and never the editor's records", async () => {
	const f = folder(START);
	await f.sync.open();
	await f.sync.edited({ ...START, "main.blocks": "<b/>", "main.ts": "b", _history: "x", "../out": "no" });
	assert.deepEqual(f.writes, ["main.ts", "main.blocks"]);
	assert.equal(f.text("main.ts"), "b");
	await f.sync.check();
	assert.equal(f.shown.length, 1, "its own write is no change to load");
});

it("loads code changed on disk, its old blocks left out to be made anew", async () => {
	const f = folder(START);
	await f.sync.open();
	f.put("main.ts", "agent's");
	await f.sync.check();
	assert.deepEqual(f.shown.at(-1), { ...START, "main.ts": "agent's", "main.blocks": "" });
});

it("stops when both changed, and keeps the side the person picks", async () => {
	for (const pick of ["mine", "theirs"] as const) {
		const f = folder(START);
		await f.sync.open();
		f.put("main.ts", "agent's");
		await f.sync.edited({ ...START, "main.ts": "leo's", "main.blocks": "<leo/>" });
		assert.equal(f.states.at(-1), "conflict");
		assert.equal(f.text("main.ts"), "agent's", "nothing written over it");
		await f.sync.check();
		assert.equal(f.shown.length, 1, "nothing loaded over his either");
		if (pick === "mine") {
			await f.sync.keepMine();
			assert.equal(f.text("main.ts"), "leo's");
		} else {
			await f.sync.takeTheirs();
			assert.equal(f.shown.at(-1)?.["main.ts"], "agent's");
			assert.equal(f.text("main.ts"), "agent's");
		}
		assert.equal(f.states.at(-1), "saved");
	}
});

it("says when the folder is no project", async () => {
	const f = folder({ "main.blocks": "<a/>" });
	await f.sync.open();
	assert.equal(f.states.at(-1), "failed");
});
