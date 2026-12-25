// The board kind on the server, over a stand-in for the toolkit: runs and their crashes, who may do what, and one user
// at a time.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { BoardKind } from "../contract.ts";
import { microbitPlugin } from "../plugin.ts";
import boardServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
process.env.PI_MICROBIT_TOOLKIT = fileURLToPath(new URL("fake-board.py", import.meta.url));

let k: KindServer<typeof BoardKind>;
beforeEach(async () => {
	k = await kindServer({ name: microbitPlugin.name, root: ROOT, server: boardServer }, BoardKind, context);
});
afterEach(() => k.close());

it("runs a program, keeps its folder, and shows its output and crash to everyone", async () => {
	const ann = await k.person("Ann");
	const board = await k.thingIn(k.pi);
	await k.role(k.pi, board, { kind: "person", person: ann.person }, "editor");
	await k.holding(ann, k.pi, board, async (ref, ctx) => {
		await until(ref.status!, (s) => s.link === "connected", within("the link", ctx));
		const result = await ref.run!({ folder: "crash" }, ctx);
		assert.equal(result.outcome, "crashed");
		assert.equal(result.crash?.line, 4);
		assert.equal(result.display, "9...9\n.9.9.\n..3..\n.9.9.\n9...9");
		await until(ref.leds!, (leds) => leds.startsWith("90009"), within("the display", ctx));
		await until(ref.status!, (s) => s.crash?.frames[0]?.mine === "yes" && s.by === "Ann", within("the crash", ctx));
		await until(ref.console!, (text) => text.includes("start\n"), within("the output", ctx));
		await until(ref.folder!, (folder) => folder === "crash", within("the folder", ctx));
		await assert.rejects(ref.run!({ folder: "missing" }, ctx), /no folder missing/);
	});
});

it("tells a second user who has the board", async () => {
	const ann = await k.person("Ann");
	const board = await k.thingIn(k.pi);
	await k.role(k.pi, board, { kind: "person", person: ann.person }, "editor");
	await k.holding(ann, k.pi, board, async (ref, ctx) => {
		await until(ref.status!, (s) => s.link === "connected", within("the link", ctx));
		const first = ref.run!({ folder: "slow" }, ctx);
		await until(ref.status!, (s) => s.folder === "slow", within("the first run", ctx));
		await assert.rejects(ref.run!({ folder: "other" }, ctx), /in use right now by Ann/);
		assert.equal((await first).outcome, "matched");
	});
});

it("lets a Participant press and stop, not run programs", async () => {
	const leo = await k.person("Leo");
	const board = await k.thingIn(k.pi);
	await k.role(k.pi, board, { kind: "person", person: leo.person }, "participant");
	await k.holding(leo, k.pi, board, async (ref, ctx) => {
		await until(ref.status!, (s) => s.link === "connected", within("the link", ctx));
		assert.equal(ref.run, undefined);
		await ref.press!({ button: "a" }, ctx);
		await ref.stop!(ctx);
	});
});
