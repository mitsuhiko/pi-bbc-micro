// The board on the server: one per Pi (`Board`, a local object), over the toolkit's process (`toolkit/board.py`), which
// alone opens the micro:bit's serial port and debug probe. Lines of JSON both ways: a request has an id its answer
// repeats; events have none. The process runs while this object lives and is started again when it ends.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { unwatchFile, watchFile } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pluginFile } from "@earendil-works/chord/plugins";
import { type FacetHost, invalid, method, obj, type PiRoamPrincipal, str } from "@earendil-works/pi-roam/v1";
import {
	type BoardStatus,
	BoardStatus as BoardStatusSchema,
	type Crash,
	EvalArgs,
	EvalResult,
	Inspection,
	Leds,
	LookArgs,
	LookResult,
	PressAndWaitArgs,
	PressArgs,
	RUN_MARK,
	RunArgs,
	RunResult,
	SendArgs,
	WaitArgs,
} from "./contract.ts";
import { EDITOR, editorReady } from "./makecode.ts";
import { PATH } from "./paths.ts";
import { microbitPlugin } from "./plugin.ts";

/** The one micro:bit of this Pi. */
export const Board = microbitPlugin.local("board-link", {
	version: 1,
	params: {},
	members: {
		status: BoardStatusSchema,
		console: str(),
		leds: Leds,
		look: method(LookArgs, LookResult),
		run: method(obj({ args: RunArgs, by: str() }), RunResult),
		wait: method(WaitArgs, RunResult),
		evaluate: method(EvalArgs, EvalResult),
		inspect: method(obj({}), Inspection),
		press: method(PressArgs),
		pressAndWait: method(PressAndWaitArgs, RunResult),
		send: method(SendArgs),
		stop: method(),
		reset: method(),
		clear: method(),
	},
});

const START: BoardStatus = {
	link: "connecting",
	problem: "",
	port: "",
	runtime: "unknown",
	phase: "idle",
	detail: "",
	folder: "",
	by: "",
	at: 0 as BoardStatus["at"],
	crash: null,
};

/** The console keeps this many characters. */
const CONSOLE = 30_000;

/** The toolkit; a test names one of its own that needs no board. */
const TOOLKIT = () => process.env.PI_MICROBIT_TOOLKIT ?? pluginFile("toolkit/board.py");

type Message = Record<string, unknown>;

/** Serves `Board` on `host`. */
export function serveBoard(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Board, (_params, self) => {
		const status = self.writable<BoardStatus>(START);
		const shown = self.writable<string>("");
		const leds = self.writable<string>("");
		const waiting = new Map<number, { resolve: (m: Message) => void; reject: (e: Error) => void }>();
		let child: ChildProcessWithoutNullStreams | undefined;
		let ended = false;
		let next = 1;
		let text = "";
		let flush: ReturnType<typeof setTimeout> | undefined;
		let again: ReturnType<typeof setTimeout> | undefined;
		let stderr = "";
		let running = ""; // who holds the board, while they do

		const print = (more: string) => {
			// MicroPython announces each restart: noise under the run's own heading.
			text = (text + more)
				.replaceAll("\r\n", "\n")
				.replace(/\n*MPY: soft reboot\n/g, "\n")
				.slice(-CONSOLE);
			flush ??= setTimeout(() => {
				flush = undefined;
				if (!ended) shown.set(text);
			}, 100);
		};

		const event = (message: Message) => {
			if (message.event === "output") print(String(message.text));
			else if (message.event === "leds") leds.set(String(message.leds));
			else if (message.event === "link") {
				const link = message.link as BoardStatus["link"];
				status.set({
					...status.value,
					link,
					problem: String(message.problem),
					port: String(message.port),
					runtime: (message.runtime as BoardStatus["runtime"]) ?? "unknown",
					...(link === "unplugged" ? { phase: "idle", detail: "", crash: null } : {}),
				});
			} else if (message.event === "phase") {
				status.set({
					...status.value,
					phase: String(message.phase),
					detail: String(message.detail),
					crash: message.crash ? crashOf(message.crash as Message) : null,
				});
			}
		};

		const start = () => {
			if (ended) return;
			stderr = "";
			const process_ = spawn("uv", ["run", "--quiet", "--script", TOOLKIT()], {
				env: { ...process.env, PATH, PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" },
			});
			child = process_;
			process_.stdin.on("error", () => {});
			process_.stderr.on("data", (data: Buffer) => {
				stderr = (stderr + data.toString("utf8")).slice(-4000);
			});
			createInterface({ input: process_.stdout }).on("line", (line) => {
				let message: Message;
				try {
					message = JSON.parse(line) as Message;
				} catch {
					return;
				}
				if (typeof message.id !== "number") {
					if (!ended) event(message);
					return;
				}
				const one = waiting.get(message.id);
				waiting.delete(message.id);
				if (message.ok === true) one?.resolve(message);
				else one?.reject(invalid("args", `micro:bit: ${String(message.error)}`));
			});
			let over = false;
			const gone = (why: string) => {
				if (over) return;
				over = true;
				for (const one of waiting.values()) one.reject(invalid("args", `micro:bit: ${why}`));
				waiting.clear();
				if (ended || child !== process_) return;
				child = undefined;
				leds.set("");
				status.set({ ...status.value, link: "connecting", problem: why, phase: "idle", crash: null });
				again = setTimeout(start, 3000);
			};
			process_.on("error", (error) => gone(`could not start uv: ${error.message}`));
			process_.on("close", (code) =>
				gone(`the board's process ended (${code}): ${stderr.trim().split("\n").pop() ?? ""}`),
			);
		};

		const ask = (cmd: string, args: object = {}) =>
			new Promise<Message>((resolve, reject) => {
				if (child === undefined) {
					reject(invalid("args", `micro:bit: ${status.value.problem || "not connected yet"}`));
					return;
				}
				const id = next++;
				waiting.set(id, { resolve, reject });
				child.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
			});

		/** Runs `job` as the one using the board; anyone else is told who that is. */
		const holding = async <T>(who: string, job: () => Promise<T>): Promise<T> => {
			if (running !== "") throw invalid("args", `micro:bit: in use right now by ${running}; try again shortly`);
			running = who;
			try {
				return await job();
			} finally {
				running = "";
			}
		};

		const changed = () => child?.stdin.end();

		self.open(
			async () => {
				start();
				// An Apply doesn't restart this for a change to the toolkit alone.
				watchFile(TOOLKIT(), { interval: 2000 }, changed);
				return null;
			},
			() => {
				ended = true;
				unwatchFile(TOOLKIT(), changed);
				if (flush !== undefined) clearTimeout(flush);
				if (again !== undefined) clearTimeout(again);
				const last = child;
				child = undefined;
				last?.stdin.end(); // it lets go of the board and ends by itself
				if (last !== undefined) setTimeout(() => last.kill("SIGKILL"), 3000).unref();
			},
		);

		return {
			status: self.derive([status], ([value]) => value),
			console: self.derive([shown], ([value]) => value),
			leds: self.derive([leds], ([value]) => value),
			look: (args) =>
				holding("someone watching the display", async () => {
					const answer = await ask("look", args);
					const frames = (answer.frames as { at: number; leds: string }[]) ?? [];
					return { frames: frames.map((frame) => ({ at: frame.at, display: drawn(frame.leds) })) };
				}),
			run: ({ args, by }) =>
				holding(by, async () => {
					status.set({
						...status.value,
						folder: args.folder,
						by,
						at: Date.now() as BoardStatus["at"],
						crash: null,
					});
					const name = args.folder.split("/").filter(Boolean).pop() ?? args.folder;
					print(`${text === "" || text.endsWith("\n") ? "" : "\n"}${RUN_MARK}${name}\n`);
					if (await isMakeCode(args.folder)) await editorReady();
					return resultOf(await ask("run", { ...args, makecode: EDITOR }));
				}),
			wait: (args) => holding("someone waiting for output", async () => resultOf(await ask("wait", args))),
			evaluate: (args) =>
				holding("someone running a line of code", async () => {
					const answer = await ask("eval", args);
					return { output: String(answer.output), error: String(answer.error) };
				}),
			inspect: () =>
				holding("someone inspecting the program", async () => {
					const answer = await ask("inspect");
					return {
						reasons: (answer.reasons as string[]) ?? [],
						frames: framesOf(answer.frames),
						registers: (answer.registers as Record<string, string>) ?? {},
					};
				}),
			press: async (args) => {
				await ask("press", { ms: args.ms ?? 150, button: args.button });
				return null;
			},
			pressAndWait: (args) =>
				holding("someone pressing a button", async () => resultOf(await ask("press", { ms: 150, ...args }))),
			send: async (args) => {
				await ask("input", args);
				return null;
			},
			// Both end whatever run or wait is going on first.
			stop: async () => {
				await ask("cancel");
				await ask("stop");
				return null;
			},
			reset: async () => {
				await ask("cancel");
				await ask("reset");
				return null;
			},
			clear: async () => {
				text = "";
				shown.set("");
				return null;
			},
		};
	});
}

/** `Leds`' 25 digits as five lines, `.` for a LED that is off. */
export function drawn(leds: string): string {
	return leds.replaceAll("0", ".").replace(/(.{5})(?=.)/g, "$1\n");
}

/** Whether `folder` holds a MakeCode project, which needs the editor's compiler. */
async function isMakeCode(folder: string): Promise<boolean> {
	const full = folder.startsWith("~/") ? join(homedir(), folder.slice(2)) : folder;
	return await access(join(full, "pxt.json")).then(
		() => true,
		() => false,
	);
}

function framesOf(value: unknown): Crash["frames"] {
	return (Array.isArray(value) ? (value as Message[]) : []).map((f) => ({
		function: String(f.function ?? ""),
		file: String(f.file ?? ""),
		line: Number(f.line ?? 0),
		address: String(f.address ?? ""),
		mine: f.mine === true ? "yes" : "no",
	}));
}

function crashOf(value: Message): Crash {
	return {
		message: String(value.message),
		file: String(value.file ?? ""),
		line: Number(value.line ?? 0),
		frames: framesOf(value.frames),
		registers: (value.registers as Record<string, string>) ?? {},
	};
}

function resultOf(answer: Message): RunResult {
	const out: RunResult = {
		outcome: answer.outcome as RunResult["outcome"],
		output: String(answer.output ?? ""),
	};
	if (typeof answer.leds === "string" && answer.leds !== "") out.display = drawn(answer.leds);
	if (answer.crash) out.crash = crashOf(answer.crash as Message);
	if (Array.isArray(answer.pushed)) out.pushed = answer.pushed as string[];
	if (typeof answer.prepared === "number") out.prepared = answer.prepared;
	return out;
}
