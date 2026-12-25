// A MakeCode project opened from a session's files in the whole app, with the real editor (installed on first use):
// its code shows as blocks, a block a person adds reaches the folder, a change of the folder reaches the editor, and
// opening alone writes nothing. Pictures in `SHOTS`. Needs Chrome and `PI_ROAM_BROWSER_TESTS=1`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { BROWSER_SKIP, openPage, owner, SHOTS, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { BoardKind, MAKECODE_ROUTE } from "../contract.ts";
import { EDITOR } from "../makecode.ts";

process.env.PI_MICROBIT_TOOLKIT = fileURLToPath(new URL("fake-board.py", import.meta.url));
const FROM = fileURLToPath(new URL("../", import.meta.url));

function plugin(): string {
	const to = join(mkdtempSync(join(tmpdir(), "microbit-")), "microbit");
	const kept = readdirSync(FROM).filter((name) => /\.(ts|tsx|css|json)$/.test(name) || name === "toolkit");
	for (const name of kept) cpSync(join(FROM, name), join(to, name), { recursive: true });
	return to;
}

/** Waits until `done` answers true. */
async function eventually(what: string, done: () => boolean): Promise<void> {
	for (let tries = 0; tries < 150; tries++) {
		if (done()) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.fail(what);
}

describe("a MakeCode project's blocks", { skip: BROWSER_SKIP }, () => {
	it("opens, saves a person's block, and follows the folder", async () => {
		if (!existsSync(EDITOR)) execFileSync("node", [join(FROM, "toolkit", "makecode.mjs"), EDITOR, MAKECODE_ROUTE]);
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "microbit-blocks-")));
		cpSync(join(FROM, "examples", "blocks-hello"), dir, { recursive: true });
		const file = (name: string) => readFileSync(join(dir, name), "utf8");
		// As written by an agent: the code after the (empty) blocks.
		utimesSync(join(dir, "main.blocks"), new Date(1e12), new Date(1e12));
		const before = ["main.ts", "main.blocks", "pxt.json"].map((name) => statSync(join(dir, name)).mtimeMs);
		const page = await openPage(
			{
				plugins: [plugin()],
				as: (server, ctx) => owner(server, ctx),
				viewport: { width: 2400, height: 1000, phone: false },
				colorScheme: "dark",
			},
			context,
		);
		const { browser, server } = page;
		try {
			const store = await thingsStore(server.host, context);
			const by = { kind: "plugin", plugin: "mitsuhiko.microbit" } as never;
			const one = await server.host.get(OneThing, { kind: ThisDevice.name }, context);
			const machine = (await until(one.thing, (id) => id !== "", within("This device", context))) as MachineId;
			const location = { kind: "folder", location: { machine, folder: dir } };
			const session = sessionOf(
				await store.makeWorkspace(
					{ kind: SessionWorkspace.name, workspace: store.pi, name: "Blocks", input: { location }, by },
					context,
				),
			);
			await store.make({ kind: BoardKind.name, name: "micro:bit", workspace: session, input: {}, by }, context);
			const at = ["~side", "pi.files.file", machine, ...join(dir, "main.blocks").split("/").filter(Boolean)];
			await browser.open(
				`${page.origin}/w/${store.pi}/${session}/-/${at.map(encodeURIComponent).join("/")}?app=pi.coding.app`,
			);
			const says = (state: string) =>
				browser.wait(`document.querySelector('[data-microbit-blocks="${state}"]') !== null`);
			await says("saved");
			await new Promise((resolve) => setTimeout(resolve, 5000)); // the editor's own arranging is over
			await browser.screenshot(join(SHOTS, "microbit-blocks-open.png"));
			const after = ["main.ts", "main.blocks", "pxt.json"].map((name) => statSync(join(dir, name)).mtimeMs);
			assert.deepEqual(after, before, "opening writes nothing");

			writeFileSync(join(dir, "main.ts"), "basic.showIcon(IconNames.Duck)\nbasic.showNumber(7)\n");
			await new Promise((resolve) => setTimeout(resolve, 9000));
			await browser.screenshot(join(SHOTS, "microbit-blocks-followed.png"));
			assert.equal(file("main.ts"), "basic.showIcon(IconNames.Duck)\nbasic.showNumber(7)\n");

			// The frame is drawn at 0.7 of its size: a place in the editor is there times that in the window.
			// A person drags "show number" away from under "show icon", in the frame: by the pointer, as they would.
			const box = await browser.box("[data-microbit-blocks] iframe");
			const mouse = (type: string, x: number, y: number) =>
				browser.call("Input.dispatchMouseEvent", {
					type,
					x: box.x + x * 0.7,
					y: box.y + y * 0.7,
					button: type === "mouseMoved" ? "none" : "left",
					buttons: type === "mouseReleased" ? 0 : 1,
					clickCount: 1,
				});
			await mouse("mousePressed", 575, 223);
			for (let step = 1; step <= 12; step++) await mouse("mouseMoved", 575 + step * 5, 223 + step * 15);
			await mouse("mouseReleased", 635, 403);
			await eventually("the person's change is written", () => !file("main.ts").includes("showNumber(7)\n"));
			await eventually("with its blocks", () => file("main.blocks").includes("device_show_number"));
			await says("saved");
			await browser.screenshot(join(SHOTS, "microbit-blocks-edited.png"));
			assert.ok(file("main.ts").includes("IconNames.Duck"));
			assert.deepEqual(readdirSync(dir).sort(), ["README.md", "main.blocks", "main.ts", "pxt.json"]);
			assert.deepEqual(browser.errors, []);
		} finally {
			await browser.close();
			await server.close(context);
		}
	});
});
