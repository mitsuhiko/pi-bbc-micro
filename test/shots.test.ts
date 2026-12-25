// Pictures of the board's view in the whole app, to look at (`SHOTS`): empty, running and crashed, as wide as a side
// pane and on a phone. Asserts what only layout can break: the console, not the page, scrolls. Needs Chrome
// (`CHROMIUM_BIN` names one it doesn't find) and `PI_ROAM_BROWSER_TESTS=1`.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { BROWSER_SKIP, openPage, owner, PHONE, SHOTS, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Board } from "../board.ts";
import { BoardKind } from "../contract.ts";

process.env.PI_MICROBIT_TOOLKIT = fileURLToPath(new URL("fake-board.py", import.meta.url));

/** The plugin alone: with its node_modules it would hold Pi Roam's own plugins, which a server refuses. */
function plugin(): string {
	const from = fileURLToPath(new URL("../", import.meta.url));
	const to = join(mkdtempSync(join(tmpdir(), "microbit-")), "microbit");
	const kept = readdirSync(from).filter((name) => /\.(ts|tsx|css|json)$/.test(name) || name === "toolkit");
	for (const name of kept) cpSync(join(from, name), join(to, name), { recursive: true });
	return to;
}

describe("the board's view", { skip: BROWSER_SKIP }, () => {
	for (const [name, viewport, colorScheme] of [
		["pane", { width: 620, height: 800, phone: false }, "dark"],
		["light", { width: 900, height: 700, phone: false }, "light"],
		["phone", PHONE, "dark"],
	] as const) {
		it(`fills its pane (${name})`, async () => {
			const page = await openPage(
				{ plugins: [plugin()], as: (server, ctx) => owner(server, ctx), viewport, colorScheme },
				context,
			);
			try {
				const { browser, server } = page;
				const store = await thingsStore(server.host, context);
				const by = { kind: "plugin", plugin: "mitsuhiko.microbit" } as never;
				const thing = await store.make(
					{ kind: BoardKind.name, name: "micro:bit", workspace: store.pi, input: {}, by },
					context,
				);
				await browser.open(`${page.origin}/at/w/${store.pi}/t/${thing}`);
				await browser.wait(`document.querySelector("[data-microbit-board]") !== null`);
				await browser.settled("[data-microbit-board]");
				await browser.screenshot(join(SHOTS, `microbit-${name}-empty.png`));
				const board = await server.host.get(Board, {}, context);
				for (let run = 0; run < 24; run++)
					await board.run({ args: { folder: "~/play/hello" }, by: "Ann" }, context);
				await browser.wait(`document.querySelector('[data-microbit-board="running"]') !== null`);
				await browser.wait(`document.querySelector("[data-microbit-board] section").innerText.includes("start")`);
				await browser.settled("[data-microbit-board]");
				await browser.screenshot(join(SHOTS, `microbit-${name}-running.png`));
				const console = `(() => {
					const box = document.querySelector("[data-microbit-board] section");
					return { scrolls: box.scrollHeight > box.clientHeight, inside: box.getBoundingClientRect().bottom <= innerHeight };
				})()`;
				assert.deepEqual(await browser.evaluate(console), { scrolls: true, inside: true }, "in the main area");
				// A session's side pane gives its views a least height and no most (coding.module.css, `.areaView`).
				await browser.evaluate(
					`(() => { const pane = document.querySelector("[data-microbit-board]").parentElement; pane.dataset.was = pane.style.cssText; pane.style.cssText = "display:flex;flex-direction:column;flex:none;block-size:auto;min-block-size:500px"; })()`,
				);
				assert.deepEqual(await browser.evaluate(console), { scrolls: true, inside: true }, "in a side pane");
				await browser.evaluate(
					`(() => { const pane = document.querySelector("[data-microbit-board]").parentElement; pane.style.cssText = pane.dataset.was; })()`,
				);
				await board.run({ args: { folder: "crash" }, by: "Ann" }, context);
				await browser.wait(`document.querySelector('[data-microbit-board="crashed"]') !== null`);
				await browser.wait(`document.querySelector("[data-microbit-board] section").innerText.includes("crash")`);
				await browser.settled("[data-microbit-board]");
				await browser.screenshot(join(SHOTS, `microbit-${name}-crashed.png`));
				assert.deepEqual(browser.errors, []);
			} finally {
				await closePage(page);
			}
		});
	}
});

/** Closes the page's browser and its server. */
async function closePage(page: Awaited<ReturnType<typeof openPage>>): Promise<void> {
	await page.browser.close();
	await page.server.close(context);
}
