// The board kind (`mitsuhiko.microbit.board`): the micro:bit v2 plugged into this Pi's computer, as people and agents
// share it. Every board thing shows the one board (`board.ts`); a thing keeps only its program folder. Programs are
// ordinary folders: MicroPython (`main.py`), Rust (`Cargo.toml`), or anything `microbit.toml` says how to build. Data
// only: every facet imports it.
import {
	arr,
	EpochMs,
	editor,
	type IdOf,
	int,
	map,
	method,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	participant,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { microbitPlugin } from "./plugin.ts";

/** The 5x5 display: 25 digits row by row, 0 (off) to 9 (brightest); empty while it can't be read. */
export const Leds = str();

/** One place in a crash's call chain, innermost first. `mine` has "yes" for the program's own files. */
export const Frame = obj({ function: str(), file: str(), line: int(), address: str(), mine: oneOf("yes", "no") });
export type Frame = Static<typeof Frame>;

/** Why a program stopped (or didn't build), and where in its source. */
export const Crash = obj({ message: str(), file: str(), line: int(), frames: arr(Frame), registers: map(str()) });
export type Crash = Static<typeof Crash>;

export const BoardStatus = obj({
	link: oneOf("connecting", "unplugged", "busy", "connected"),
	problem: str(),
	port: str(),
	/** What the board runs: MicroPython, whose prompt takes typing, or a native program. */
	runtime: oneOf("unknown", "micropython", "native"),
	/** `idle`, `building`, `downloading`, `flashing`, `pushing`, `running`, `finished`, `crashed`, `stopped`, `build-failed`. */
	phase: str(),
	detail: str(),
	/** The folder of the program put on the board last, and who did. */
	folder: str(),
	by: str(),
	at: EpochMs,
	crash: nullable(Crash),
});
export type BoardStatus = Static<typeof BoardStatus>;

/** How a run (or a wait) ended: `running` is the time being up with the program still going. */
export const RunResult = obj({
	outcome: oneOf("matched", "finished", "crashed", "build-failed", "running", "cancelled"),
	output: str(),
	crash: opt(Crash),
	/** What the display shows at the end: five lines, `.` for a LED that is off, 1 to 9 for its brightness. */
	display: opt(str()),
	/** Files copied (MicroPython: only changed ones) or the program flashed. */
	pushed: opt(arr(str())),
	/** Seconds building and pushing took. */
	prepared: opt(num()),
});
export type RunResult = Static<typeof RunResult>;

/** What the display showed, from when (seconds into the look). */
export const LookResult = obj({ frames: arr(obj({ at: num(), display: str() })) });

const seconds = opt(num({ min: 0, max: 120 }));
export const RunArgs = obj({ folder: str({ min: 1, max: 4096 }), until: opt(str({ max: 500 })), seconds });
export const WaitArgs = obj({ until: opt(str({ max: 500 })), seconds });
export const EvalArgs = obj({ code: str({ min: 1, max: 20_000 }), seconds });
export const LookArgs = obj({ seconds: opt(num({ min: 0, max: 20 })) });
export const EvalResult = obj({ output: str(), error: str() });
export const PressArgs = obj({ button: oneOf("a", "b", "ab"), ms: opt(int({ min: 20, max: 10_000 })) });
/** Presses and, with `until`, follows the output from the press on. */
export const PressAndWaitArgs = obj({
	button: oneOf("a", "b", "ab"),
	ms: opt(int({ min: 20, max: 10_000 })),
	until: opt(str({ max: 500 })),
	seconds,
});
export const SendArgs = obj({ text: str({ max: 4000 }) });
export const Inspection = obj({ reasons: arr(str()), frames: arr(Frame), registers: map(str()) });

/** A board's one view. */
export const BoardView = microbitPlugin.view("board");

/** The board: Watch sees it; Play (Participant) presses, stops, resets, types; Develop (Editor) runs programs. */
export const BoardKind = microbitPlugin.thing("board", {
	version: 1,
	make: { atLeast: editor },
	state: { status: BoardStatus, console: str(), folder: str(), leds: Leds },
	methods: {
		run: method(RunArgs, RunResult),
		wait: method(WaitArgs, RunResult),
		evaluate: method(EvalArgs, EvalResult),
		inspect: method(obj({}), Inspection),
		look: method(LookArgs, LookResult),
		press: method(PressArgs),
		pressAndWait: method(PressAndWaitArgs, RunResult),
		send: method(SendArgs),
		stop: method(),
		reset: method(),
		clear: method(),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["status", "console", "folder", "leds"],
			atLeast: viewer,
		},
		play: {
			label: messages.message("tickPlay"),
			gives: ["read", "press", "pressAndWait", "look", "stop", "reset", "clear", "wait"],
			atLeast: participant,
		},
		develop: {
			label: messages.message("tickDevelop"),
			gives: ["play", "run", "evaluate", "inspect", "send"],
			atLeast: editor,
		},
	},
});
export type BoardId = IdOf<typeof BoardKind>;
export const BoardId = str<BoardId>();

/** Begins the console's line that heads a run; the program's name follows. */
export const RUN_MARK = "\u25b8 ";

/** Where this Pi serves the MakeCode editor. */
export const MAKECODE_ROUTE = microbitPlugin.route("makecode");
