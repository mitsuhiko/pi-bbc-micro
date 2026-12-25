// The board kind on the server: every thing forwards to the one board (`board.ts`) and keeps its program folder.
import { defineFacet, str } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Board, serveBoard } from "./board.ts";
import { BoardKind } from "./contract.ts";
import { serveMakeCode } from "./makecode.ts";
import { microbitPlugin } from "./plugin.ts";

/** The program folder run last from this thing: what its Run button runs. */
const Folder = microbitPlugin.thingValue(BoardKind, "folder", { version: 1, schema: str(), empty: "" });

export default defineFacet((host) => {
	serveBoard(host);
	serveMakeCode(host);
	thingServer(host, BoardKind, {
		values: [Folder],
		implement: ({ thing, self }) => {
			const board = self.get(Board, {});
			const folder = Folder.at(self, thing);
			return {
				status: () => board.status,
				console: () => board.console,
				folder: () => folder.value,
				leds: () => board.leds,
				look: (args, ctx) => board.look(args, ctx),
				run: async (args, ctx) => {
					await folder.update(() => args.folder, ctx);
					const by = ctx.principal?.kind === "person" ? ctx.principal.name : "Pi";
					return board.run({ args, by }, ctx);
				},
				wait: (args, ctx) => board.wait(args, ctx),
				evaluate: (args, ctx) => board.evaluate(args, ctx),
				inspect: (args, ctx) => board.inspect(args, ctx),
				press: (args, ctx) => board.press(args, ctx),
				pressAndWait: (args, ctx) => board.pressAndWait(args, ctx),
				send: (args, ctx) => board.send(args, ctx),
				stop: (ctx) => board.stop(ctx),
				reset: (ctx) => board.reset(ctx),
				clear: (ctx) => board.clear(ctx),
			};
		},
	});
});
