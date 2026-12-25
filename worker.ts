// The board on a session's worker: the agents' tools and what they are told about the board.

import {
	agentKind,
	agentTool,
	bool,
	defineFacet,
	int,
	type JsonObject,
	num,
	obj,
	oneOf,
	opt,
	str,
	Workspace,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { chord, type PromptSection } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	type HeldThing,
	MAKER_NOTE,
	makeAsAgents,
	type SessionObjects,
	thingHarness,
	thingTools,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { BoardId, BoardKind, BoardStatus, EvalResult, Inspection, LookResult, RunResult } from "./contract.ts";

const OPEN = agentTool(Workspace.name, "open");
const KIND = agentKind(BoardKind.name);
const FROM = `\`board\` from ${agentTool(Workspace.name, "things")}({ kind: "${KIND}" }) or a make's answer`;

const INSTRUCTIONS = [
	"The board is a BBC micro:bit v2 (nRF52833: Cortex-M4F at 64 MHz, 512 KB flash, 128 KB RAM; 5x5 LEDs, buttons A and " +
		"B, touch logo, accelerometer, compass, microphone, speaker, 2.4 GHz radio) plugged into the Pi's computer. " +
		"Only these tools open its serial port and debug probe: never use screen, mpremote, pyocd or probe-rs beside " +
		"them, and never copy files to the MICROBIT drive.",
	"A program is an ordinary folder on This device that you write with your file tools. `main.py` in it: MicroPython " +
		"(v2 API, `from microbit import *`; every .py beside it is copied too, the board's file system has no folders). " +
		"`Cargo.toml` in it: Rust, built with cargo in release. `pxt.json` in it: MakeCode, blocks and code in one (below). " +
		"Anything else says how in `microbit.toml`: " +
		'`build = "make"` (a shell command) and `program = "out/game.elf"` (ELF or HEX); also `bin = "name"` when cargo ' +
		'makes several, `files = ["data.txt"]` to copy more files with MicroPython. Working starting points are the ' +
		"examples/python-hello, examples/rust-hello and examples/blocks-hello folders of ~/Development/pi-bbc-micro: copy one.",
	"Work in a loop: run with `until` some text the program prints when it got where you want (print such marks), read " +
		"the outcome, fix, run again. `crashed` and `build-failed` say the message, file and line. `running` means the " +
		"time was up and it still runs. The program goes on after run answers; wait reads on from there.",
	"press works for buttons A and B in any program, without its help: it holds the button's pin down. look and every " +
		"run, wait and press answer say what the LEDs show, for MicroPython and Rust programs (not MakeCode), also without their help: " +
		"check what you draw. Print what you need to know about the sensors. What only a person can do (tilt, shake, clap, touch the logo, say " +
		"whether it looks or sounds right), ask for in the conversation, then wait for the text it causes.",
	"Rust: log with rtt-target (`rtt_init_print!()`, `rprintln!`) and panic with panic-rtt-target, whose output comes " +
		"back here; keep `debug = 2` in the release profile so crashes name their lines. inspect stops a Rust program " +
		"for a moment and says where it is: for one that hangs. Its callers are found by scanning the stack, so a frame " +
		"may be stale.",
	"MakeCode (for people who think in blocks, children first): a folder with `pxt.json`, `main.ts` (MakeCode's " +
		"TypeScript: `basic.showIcon(IconNames.Heart)`, `input.onButtonPressed(Button.A, function () {})`) and " +
		"`main.blocks`. A person opens `main.blocks` from the session's files: it shows and edits the project as blocks, " +
		"live from the folder. You edit `main.ts` alone, never `main.blocks`: the open editor makes the blocks anew from " +
		"it at once (a new project's `main.blocks` is an empty file, written before `main.ts`). Read `main.ts` again before " +
		"each edit, as the person may have moved blocks since. Keep to code that has blocks: MakeCode's own APIs, " +
		"`function ()` handlers at the top level, `let` variables, `if`, `while`, `for`, `basic.forever`; no classes, arrow " +
		"functions, interfaces or generics, which show as grey text. Only the extensions pxt.json has built in " +
		"(core, radio, microphone) work, as everything runs without the network. `serial.writeLine` reaches the console. " +
		"The display can't be read back for these programs. When you help a child, hint and explain in blocks; change " +
		"their program only when asked.",
	`Show the board to people with ${OPEN}({ thing: board }).`,
].join("\n\n");

export default defineFacet((_host, self) => {
	thingTools(self, BoardKind, {
		description:
			"The BBC micro:bit v2 plugged into the Pi's computer: run MicroPython, Rust, MakeCode blocks or other programs on it, read " +
			"their output and crashes, press its buttons.",
		instructions: INSTRUCTIONS,
		tools: ({ here }) => [make(here), status(), run(), wait(), evaluate(), press(), look(), control(), inspect()],
	});
	thingHarness(self, BoardKind, (things) => ({ prompt: [section(things)] }));
});

function onBoard({ board }: { readonly board: string }): JsonObject {
	return { board };
}

const Seconds = opt(num({ min: 0, max: 120 }));
const Until = opt(str({ max: 500 }));

function make(here: SessionObjects["here"]) {
	return defineTool({
		name: "make",
		description:
			`Makes a micro:bit thing (the board, its console and controls) in your session, or in a place ` +
			`(${WORKSPACE_FROM}): one per project is enough, all show the same board. Answers \`{ board }\`; show it ` +
			`with ${OPEN}. ${MAKER_NOTE}`,
		parameters: obj({ workspace: opt(WorkspaceId), name: str({ min: 1, max: 200 }) }),
		structuredOutputSchema: obj({ board: BoardId }),
		execute: async ({ workspace, name }, _api, context) =>
			answered({
				board: await chord((ctx) => makeAsAgents(here, workspace, BoardKind, { name, input: {} }, ctx), context),
			}),
	});
}

function status() {
	return defineTool({
		name: "status",
		subject: onBoard,
		description:
			`The board (${FROM}): whether it is plugged in, what it is doing, the program's folder, its last crash, and ` +
			"the end of its console (`characters`, default 4000).",
		parameters: obj({ board: BoardId, characters: opt(int({ min: 0, max: 30_000 })) }),
		structuredOutputSchema: obj({ status: BoardStatus, console: str() }),
		replay: "safe",
		execute: async ({ board, characters }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const ref = await getThingWith(BoardKind, board, "read", ctx);
					const text = ref.console.value;
					return {
						status: ref.status.value,
						console: text.slice(Math.max(0, text.length - (characters ?? 4000))),
					};
				}, context),
			),
	});
}

function run() {
	return defineTool({
		name: "run",
		subject: onBoard,
		description:
			`Builds the program in \`folder\` (a full path or ~/…), puts it on the board (${FROM}) and starts it, then ` +
			"follows it until its output has `until`, it crashes, it ends, or `seconds` are up (default 5; building and " +
			"flashing don't count). Answers the outcome, the output, and for a crash or failed build its message, file, " +
			"line and calls. Replaces the program that was on the board.",
		parameters: obj({ board: BoardId, folder: str({ min: 1, max: 4096 }), until: Until, seconds: Seconds }),
		structuredOutputSchema: RunResult,
		execute: async ({ board, ...args }, _api, context) =>
			answered(
				await chord(async (ctx) => (await getThingWith(BoardKind, board, "develop", ctx)).run(args, ctx), context),
			),
	});
}

function wait() {
	return defineTool({
		name: "wait",
		subject: onBoard,
		description:
			`Follows the program running on the board (${FROM}) from now on: until new output has \`until\`, or ` +
			"`seconds` are up (default 5). Without `until`, a crash or the program's end answers too. For what you " +
			"asked a person to do.",
		parameters: obj({ board: BoardId, until: Until, seconds: Seconds }),
		structuredOutputSchema: RunResult,
		execute: async ({ board, ...args }, _api, context) =>
			answered(
				await chord(async (ctx) => (await getThingWith(BoardKind, board, "play", ctx)).wait(args, ctx), context),
			),
	});
}

function evaluate() {
	return defineTool({
		name: "eval",
		subject: onBoard,
		description:
			`Runs Python \`code\` on the board (${FROM}) at MicroPython's prompt: an expression answers its value. It ` +
			"stops the program first (control's restart starts it again). To try the API and read sensors.",
		parameters: obj({ board: BoardId, code: str({ min: 1, max: 20_000 }), seconds: Seconds }),
		structuredOutputSchema: EvalResult,
		execute: async ({ board, ...args }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(BoardKind, board, "develop", ctx)).evaluate(args, ctx),
					context,
				),
			),
	});
}

function press() {
	return defineTool({
		name: "press",
		subject: onBoard,
		description:
			`Presses button \`a\`, \`b\` or both (\`ab\`) of the board (${FROM}) for \`ms\` (default 150), in whatever ` +
			"program runs. With `until`, waits up to `seconds` for that text and answers the output since the press.",
		parameters: obj({
			board: BoardId,
			button: oneOf("a", "b", "ab"),
			ms: opt(int({ min: 20, max: 10_000 })),
			until: Until,
			seconds: Seconds,
		}),
		structuredOutputSchema: obj({ matched: bool(), output: str(), display: opt(str()) }),
		execute: async ({ board, button, ms, until, seconds }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const ref = await getThingWith(BoardKind, board, "play", ctx);
					const args = ms === undefined ? { button } : { button, ms };
					const pressed = await ref.pressAndWait(
						{ ...args, ...(until === undefined ? {} : { until }), ...(seconds === undefined ? {} : { seconds }) },
						ctx,
					);
					const { output, display } = pressed;
					return { matched: pressed.outcome === "matched", output, ...(display === undefined ? {} : { display }) };
				}, context),
			),
	});
}

function look() {
	return defineTool({
		name: "look",
		subject: onBoard,
		description:
			`What the 5x5 display of the board (${FROM}) shows: five lines, \`.\` a LED that is off, 1 to 9 its ` +
			"brightness, `at` when in the look it came. Now, or each picture over `seconds` (at most 20): for animations " +
			"and scrolled text. It misses what shows for less than about a tenth of a second.",
		parameters: obj({ board: BoardId, seconds: opt(num({ min: 0, max: 20 })) }),
		structuredOutputSchema: LookResult,
		replay: "safe",
		execute: async ({ board, ...args }, _api, context) =>
			answered(
				await chord(async (ctx) => (await getThingWith(BoardKind, board, "play", ctx)).look(args, ctx), context),
			),
	});
}

function control() {
	return defineTool({
		name: "control",
		subject: onBoard,
		description: `Stops the program on the board (${FROM}), or restarts it from the beginning.`,
		parameters: obj({ board: BoardId, action: oneOf("stop", "restart") }),
		structuredOutputSchema: obj({ ok: bool() }),
		execute: async ({ board, action }, _api, context) => {
			await chord(async (ctx) => {
				const ref = await getThingWith(BoardKind, board, "play", ctx);
				await (action === "stop" ? ref.stop(ctx) : ref.reset(ctx));
			}, context);
			return answered({ ok: true });
		},
	});
}

function inspect() {
	return defineTool({
		name: "inspect",
		subject: onBoard,
		description:
			`Where a Rust (or other native) program on the board (${FROM}) is right now: function, file and line, likely ` +
			"callers, registers. It stops for a moment and goes on.",
		parameters: obj({ board: BoardId }),
		structuredOutputSchema: Inspection,
		execute: async ({ board }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(BoardKind, board, "develop", ctx)).inspect({}, ctx),
					context,
				),
			),
	});
}

/** What a session that can reach a board is told: that there is one, and what is on it. */
function section(things: readonly HeldThing<typeof BoardKind>[]): PromptSection {
	return {
		key: "microbit",
		render: () => {
			try {
				const last = things[things.length - 1];
				if (last === undefined) return undefined;
				const now = withTicks(last.ref, "read")?.status.value;
				return [
					`A BBC micro:bit v2 is shared here as the thing ${last.thing} (${KIND}); read \`api("${KIND}")\` before your ` +
						"first program. People and you write MicroPython, Rust or MakeCode (blocks) programs in folders and run them on it: run, " +
						"read the outcome, fix, run again. It is one real board: running replaces what is on it.",
					...(now === undefined ? [] : [`It is ${now.link}${now.folder ? `; last program: ${now.folder}` : ""}.`]),
				].join("\n");
			} catch {
				return undefined; // its state isn't there yet
			}
		},
	};
}
