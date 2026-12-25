// The board's view, filling its pane: a bar (the program and what it is doing, then Restart, Stop and Run), the folder to run while it is being chosen, the last crash, the
// board's face (its LEDs live between its two buttons), and the console everyone shares, which takes the
// rest and scrolls on its own.

import { Button, IconButton, Input, Notice } from "@earendil-works/elanor-react";
import {
	DeleteIcon,
	ErrorLine,
	FolderOpenIcon,
	RestartAltIcon,
	StopCircleIcon,
	type ThingViewProps,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import styles from "./board.module.css";
import { type BoardKind, type Crash, RUN_MARK } from "./contract.ts";
import { messages } from "./messages.ts";

export const BOARD_READ = ["status", "console", "folder", "leds"] as const;

type Props = ThingViewProps<typeof BoardKind, typeof BOARD_READ>;

/** The phases that are the board being made ready: Run waits, the dot pulses. */
const PREPARING: readonly string[] = ["building", "downloading", "flashing", "pushing"];

/** A path's last part. */
const nameOf = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

export function BoardScreen({ held }: Props) {
	const { t } = useMessages(messages);
	const { status, console: output, folder, leds } = held.data;
	const { play, develop } = held.can;
	const run = useAction(held);
	const act = useAction(held);
	const clearing = useAction(held);
	const [choosing, setChoosing] = useState(false);
	const on = status.link === "connected";
	const chosen = folder || status.folder;
	const shown = status.folder || folder;
	const tone = !on
		? "off"
		: status.phase === "crashed" || status.phase === "build-failed"
			? "failed"
			: PREPARING.includes(status.phase)
				? "preparing"
				: status.phase === "running"
					? "running"
					: "ready";
	const start = (path: string) => {
		if (develop !== undefined) void run.run((ctx) => develop.run({ folder: path, seconds: 0 }, ctx));
	};

	return (
		<div className={styles.view} data-microbit-board={status.phase}>
			<div className={styles.bar}>
				<span className={styles.dot} data-tone={tone} />
				<div className={styles.what} title={shown}>
					<span className={styles.program}>{shown === "" ? t("noProgram") : nameOf(shown)}</span>
					<span className={styles.state}>
						{!on
							? t(status.link)
							: status.phase === "flashing" && status.detail.endsWith("%")
								? `${t("phase", status.phase)} ${status.detail}`
								: t("phase", status.phase)}
					</span>
				</div>
				{play === undefined ? null : (
					<fieldset className={styles.group}>
						<IconButton
							aria-label={t("reset")}
							title={t("reset")}
							disabled={!on}
							onClick={() => void act.run((ctx) => play.reset(ctx))}
						>
							<RestartAltIcon />
						</IconButton>
						<IconButton
							aria-label={t("stop")}
							title={t("stop")}
							disabled={!on || status.phase !== "running"}
							onClick={() => void act.run((ctx) => play.stop(ctx))}
						>
							<StopCircleIcon />
						</IconButton>
						{develop === undefined ? null : (
							<>
								<IconButton
									aria-label={t("change")}
									aria-expanded={choosing || chosen === ""}
									title={t("change")}
									onClick={() => setChoosing(!choosing)}
								>
									<FolderOpenIcon />
								</IconButton>
								<Button
									className={styles.start}
									pending={run.pending}
									disabled={!on || chosen === "" || PREPARING.includes(status.phase)}
									onClick={() => start(chosen)}
								>
									{t("run")}
								</Button>
							</>
						)}
					</fieldset>
				)}
			</div>
			{develop !== undefined && (choosing || chosen === "") ? (
				<FolderForm
					key={chosen}
					folder={chosen}
					onRun={(path) => {
						setChoosing(false);
						start(path);
					}}
					ready={on}
				/>
			) : null}
			<ErrorLine text={run.error ?? act.error ?? clearing.error} />
			{on && !(status.problem === "") ? <ErrorLine text={status.problem} /> : null}
			{status.crash === null ? null : <CrashNotice crash={status.crash} folder={status.detail || status.folder} />}
			<Face
				leds={on ? leds : ""}
				onPress={
					play === undefined || !on
						? undefined
						: (button) => void act.overlap((ctx) => play.press({ button }, ctx))
				}
			/>
			<div className={styles.consoleBox}>
				<div className={styles.consoleArea}>
					<Console output={output} empty={on ? t("empty") : status.problem || t("plugIn")} label={t("console")} />
					{play === undefined || output === "" ? null : (
						<IconButton
							aria-label={t("clear")}
							className={styles.clear}
							title={t("clear")}
							onClick={() => void clearing.run((ctx) => play.clear(ctx))}
						>
							<DeleteIcon />
						</IconButton>
					)}
				</div>
				{develop !== undefined && on && status.runtime === "micropython" ? (
					<Typing onLine={(line) => void act.run((ctx) => develop.send({ text: `${line}\r` }, ctx))} />
				) : null}
			</div>
		</div>
	);
}

/** The board's face as it is right now: its display between buttons A and B, which press the real ones. */
function Face(props: { readonly leds: string; readonly onPress: ((button: "a" | "b") => void) | undefined }) {
	const { t } = useMessages(messages);
	const { leds, onPress } = props;
	const key = (button: "a" | "b") => (
		<button
			aria-label={t("press", button.toUpperCase())}
			className={styles.key}
			disabled={onPress === undefined}
			title={t("press", button.toUpperCase())}
			type="button"
			onClick={() => onPress?.(button)}
		>
			{button.toUpperCase()}
		</button>
	);
	return (
		<div className={styles.face}>
			{key("a")}
			<div aria-label={t("display")} className={styles.leds} data-leds={leds} role="img">
				{Array.from({ length: 25 }, (_, index) => {
					const level = Number(leds[index] ?? 0);
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: a LED is its place
						<span key={index}>
							<i style={{ opacity: level === 0 ? 0 : 0.25 + (level / 9) * 0.75 }} />
						</span>
					);
				})}
			</div>
			{key("b")}
		</div>
	);
}

/** The folder of the program to run, typed; Enter runs it. */
function FolderForm(props: {
	readonly folder: string;
	readonly ready: boolean;
	readonly onRun: (path: string) => void;
}) {
	const { t } = useMessages(messages);
	const [path, setPath] = useState(props.folder);
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (props.ready && path.trim() !== "") props.onRun(path.trim());
			}}
		>
			<Input
				aria-label={t("folder")}
				className={styles.path}
				placeholder={t("folderHint")}
				spellCheck={false}
				value={path}
				onChange={(event) => setPath(event.target.value)}
			/>
		</form>
	);
}

/** Why the program stopped and where in its source; its calls on demand. */
function CrashNotice({ crash, folder }: { readonly crash: Crash; readonly folder: string }) {
	const { t } = useMessages(messages);
	const short = (file: string) =>
		folder !== "" && file.startsWith(`${folder}/`) ? file.slice(folder.length + 1) : nameOf(file);
	const said = (
		<>
			{crash.message}{" "}
			{crash.file === "" ? null : (
				<code className={styles.place} title={crash.file}>
					{t("at", short(crash.file), crash.line)}
				</code>
			)}
		</>
	);
	return (
		<Notice.Root className={styles.crash} live={false} semantic="negative">
			<Notice.Icon />
			{crash.frames.length > 1 ? (
				<Notice.Trigger title={t("calls")}>{said}</Notice.Trigger>
			) : (
				<Notice.Title>{said}</Notice.Title>
			)}
			{crash.frames.length > 1 ? (
				<Notice.Detail>
					<ol className={styles.frames}>
						{crash.frames.slice(0, 12).map((frame, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: a crash's frames never change
							<li key={index} data-mine={frame.mine}>
								<code>{frame.function || frame.address}</code>
								{frame.file === "" ? null : <span>{t("at", short(frame.file), frame.line)}</span>}
							</li>
						))}
					</ol>
				</Notice.Detail>
			) : null}
		</Notice.Root>
	);
}

/** The output, each run under its name; it stays at its end unless the reader scrolled up. */
function Console(props: { readonly output: string; readonly empty: string; readonly label: string }) {
	const box = useRef<HTMLElement>(null);
	const follow = useRef(true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: new output is what moves the console
	useEffect(() => {
		const element = box.current;
		if (element !== null && follow.current) element.scrollTop = element.scrollHeight;
	}, [props.output]);
	useEffect(() => {
		const element = box.current;
		if (element === null) return;
		const resized = new ResizeObserver(() => {
			if (follow.current) element.scrollTop = element.scrollHeight;
		});
		resized.observe(element);
		return () => resized.disconnect();
	}, []);
	const parts: { readonly name: string; readonly text: string }[] = [];
	for (const [index, part] of `\n${props.output}`.split(`\n${RUN_MARK}`).entries()) {
		const cut = part.indexOf("\n");
		if (index === 0) {
			if (part.trim() !== "") parts.push({ name: "", text: part.slice(1) });
		} else parts.push({ name: cut < 0 ? part : part.slice(0, cut), text: cut < 0 ? "" : part.slice(cut + 1) });
	}
	return (
		<section
			ref={box}
			aria-label={props.label}
			className={styles.console}
			data-selectable=""
			onScroll={(event) => {
				const element = event.currentTarget;
				follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
			}}
		>
			{parts.length === 0 ? <p className={styles.empty}>{props.empty}</p> : null}
			{parts.map((part, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: runs are only added at the end
				<div key={index} data-current={index === parts.length - 1 ? "yes" : "no"} className={styles.run}>
					{part.name === "" ? null : <div className={styles.runName}>{part.name}</div>}
					<pre>{part.text.replace(/^\n+|\n+$/g, "")}</pre>
				</div>
			))}
		</section>
	);
}

/** A line for MicroPython, as at its prompt. */
function Typing({ onLine }: { readonly onLine: (line: string) => void }) {
	const { t } = useMessages(messages);
	const [line, setLine] = useState("");
	return (
		<form
			className={styles.typing}
			onSubmit={(event) => {
				event.preventDefault();
				onLine(line);
				setLine("");
			}}
		>
			<span aria-hidden="true">{">>>"}</span>
			<input
				aria-label={t("inputHint")}
				autoCapitalize="off"
				autoComplete="off"
				placeholder={t("inputHint")}
				spellCheck={false}
				value={line}
				onChange={(event) => setLine(event.target.value)}
			/>
		</form>
	);
}
