// The viewer and editor of MakeCode projects in the File pane: a project's `main.blocks` shows as its blocks, in
// MakeCode itself (`makecode.ts`: this Pi's own copy, sealed in its frame). `BlocksSync` keeps the project's folder and
// the editor the same; the files are read and written as the person, through their `Files`, on whichever machine they
// are. Run compiles the folder and puts it on the board of a micro:bit thing within reach.

import { Button, Text } from "@earendil-works/elanor-react";
import { parentPath, type ThingId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Files } from "@earendil-works/pi-roam/v1/files";
import {
	ErrorLine,
	type PlainAccess,
	useAction,
	useHeld,
	useMessages,
	useThing,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import type { FileViewerProps } from "@earendil-works/pi-roam/v1/web/files";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import styles from "./blocks.module.css";
import { BlocksSync, type ProjectText, type SyncState } from "./blocks-sync.ts";
import { BoardKind, MAKECODE_ROUTE } from "./contract.ts";
import { messages } from "./messages.ts";

type Spot = { readonly workspace: WorkspaceId; readonly machine: MachineId; readonly folder: string };

/** How often the folder is looked at for changes made without the editor. */
const LOOK_MS = 1500;

/** How long after it loaded a project a save is still the editor's own, whatever the person does. */
const SETTLE_MS = 1500;

export function BlocksViewer({ file, onStatus }: FileViewerProps) {
	const { t } = useMessages(messages);
	const action = useAction();
	const [spot, setSpot] = useState<Spot | undefined>(undefined);
	const find = useEffectEvent(async () => {
		// A viewer is told its file's path, not its machine: the download address names both, and the workspace.
		const asked = await action.overlap((ctx) => file.url("once", ctx));
		const folder = parentPath(file.path);
		const at = asked.kind === "done" ? /\/download\/([^/?]+)\/([^/?]+)\//.exec(asked.value) : null;
		if (at === null || folder === undefined) {
			onStatus({ kind: "failed", text: asked.kind === "failed" ? asked.error : t("blocksNowhere") });
			return;
		}
		setSpot({
			workspace: decodeURIComponent(at[1]!) as WorkspaceId,
			machine: decodeURIComponent(at[2]!) as MachineId,
			folder,
		});
		onStatus({ kind: "shown" });
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: another file is another project
	useEffect(() => void find(), [file.path]);
	return spot === undefined ? null : <Project key={`${spot.machine} ${spot.folder}`} spot={spot} />;
}

function Project({ spot }: { readonly spot: Spot }) {
	const files = useHeld(Files, { workspace: spot.workspace, machine: spot.machine }, []);
	if (files.kind === "failed") return <ErrorLine text={files.error} />;
	if (files.kind !== "ready") return null;
	return <Editor files={files.held.plain} folder={spot.folder} workspace={spot.workspace} />;
}

function Editor(props: {
	readonly files: PlainAccess<typeof Files>;
	readonly folder: string;
	readonly workspace: WorkspaceId;
}) {
	const { t, locale } = useMessages(messages);
	const { files, folder, workspace } = props;
	const action = useAction();
	const frame = useRef<HTMLIFrameElement>(null);
	const [state, setState] = useState<SyncState>({ kind: "loading" });
	const [ready, setReady] = useState(false);
	const editor = useRef<{ sync: BlocksSync } | undefined>(undefined);

	/** A call to the files as this component's; its refusal thrown, for `BlocksSync` to say. */
	const ask = useEffectEvent(async <T,>(call: Parameters<typeof action.overlap<T>>[0]): Promise<T> => {
		const settled = await action.overlap(call);
		if (settled.kind === "done") return settled.value;
		throw new Error(settled.error || t("blocksGone"));
	});
	const at = (name: string) => `${folder}/${name}`;
	const stamp = useEffectEvent((name: string) =>
		ask(async (ctx) => {
			const found = await files.entry({ folder, name }, ctx);
			return found.kind === "present" ? `${found.entry.modified}:${found.entry.size}` : undefined;
		}),
	);
	const read = useEffectEvent((name: string) =>
		ask(async (ctx) => {
			const content = await files.read({ path: at(name) }, ctx);
			if (content.kind !== "text") throw new Error(t("blocksNoText", name));
			return content.text;
		}),
	);
	const write = useEffectEvent((name: string, text: string) =>
		ask(async (ctx) => {
			const { url } = await files.upload({ folder, name }, ctx);
			const answer = await fetch(url, { method: "PUT", body: new Blob([text]) });
			if (!answer.ok) throw new Error(t("blocksNotSaved", name));
		}),
	);

	useEffect(() => {
		let asked = 0;
		let loads = 0;
		let started = false; // the editor asked for its projects
		let shown: string | undefined; // the project it shows, by the editor's id
		const old = new Set<string>(); // projects it showed before
		// The editor tidies what it loads (its blocks made from the code, its settings): a save is the person's only
		// once they went into the frame, which then has the page's focus.
		let settled = Number.POSITIVE_INFINITY;
		let touched = false;
		const answers = new Map<string, () => void>();
		let waiting: ProjectText | undefined;
		const post = (message: object) => frame.current?.contentWindow?.postMessage(message, "*");
		const tell = (act: string, more: object = {}) =>
			new Promise<void>((done) => {
				const id = `pi-${++asked}`;
				answers.set(id, done);
				post({ type: "pxteditor", id, action: act, response: true, ...more });
			});

		const load = (text: ProjectText) => {
			if (!started) {
				waiting = text;
				return;
			}
			if (shown !== undefined) old.add(shown);
			shown = undefined;
			settled = Number.POSITIVE_INFINITY;
			touched = false;
			if (document.activeElement === frame.current) frame.current?.blur();
			const mine = ++loads;
			void tell("importproject", { project: projectOf(text, nameOf(folder)) })
				// Without blocks it opens as code: switching makes them from it.
				.then(() => (mine === loads && text["main.blocks"] === "" ? tell("switchblocks") : undefined))
				.then(() => {
					if (mine !== loads) return;
					settled = Date.now() + SETTLE_MS;
					setReady(true);
				});
		};
		const sync = new BlocksSync({ stamp, read, write }, load, setState);
		editor.current = { sync };

		const heard = (event: MessageEvent) => {
			if (event.source !== frame.current?.contentWindow || typeof event.data !== "object" || event.data === null)
				return;
			const message = event.data as {
				type?: string;
				action?: string;
				id?: string;
				response?: boolean;
				project?: { header?: { id?: string }; text?: Record<string, string> };
			};
			if (message.type === "pxteditor" && message.id !== undefined) {
				answers.get(message.id)?.();
				answers.delete(message.id);
			}
			if (message.type !== "pxthost") return;
			if (message.action === "workspacesync") {
				post({ ...message, success: true, projects: [], controllerId: "pi", editor: { searchBar: true } });
				return;
			}
			if (message.response === true) post({ type: "pxthost", id: message.id, success: true });
			if (message.action === "workspaceloaded" && !started) {
				started = true;
				if (waiting !== undefined) load(waiting);
			}
			const id = message.project?.header?.id;
			const text = message.project?.text;
			if (message.action !== "workspacesave" || id === undefined || text === undefined || old.has(id)) return;
			shown = id;
			touched ||= Date.now() > settled && document.activeElement === frame.current;
			if (touched) void sync.edited(text);
			else sync.settle(text);
		};
		window.addEventListener("message", heard);
		void sync.open();
		const looking = setInterval(() => {
			if (!document.hidden) void sync.check();
		}, LOOK_MS);
		return () => {
			clearInterval(looking);
			window.removeEventListener("message", heard);
		};
	}, [folder]);

	return (
		<div className={styles.view} data-microbit-blocks={ready ? state.kind : "loading"}>
			<div className={styles.bar}>
				<Text className={styles.state} role="status">
					{state.kind === "failed"
						? ""
						: ready || state.kind === "conflict"
							? t("blocksState", state.kind)
							: t("blocksLoading")}
				</Text>
				{state.kind === "conflict" ? (
					<>
						<Button
							density="compact"
							hierarchy="secondary"
							onClick={() => void editor.current?.sync.takeTheirs()}
						>
							{t("blocksTheirs")}
						</Button>
						<Button density="compact" hierarchy="secondary" onClick={() => void editor.current?.sync.keepMine()}>
							{t("blocksMine")}
						</Button>
					</>
				) : null}
				<RunButton folder={folder} ready={ready && state.kind === "saved"} workspace={workspace} />
			</div>
			{state.kind === "failed" ? <ErrorLine text={state.error} /> : null}
			<div className={styles.stage}>
				<iframe
					ref={frame}
					allow="autoplay"
					className={styles.frame}
					src={`${MAKECODE_ROUTE}/index.html?controller=1&nocookiebanner=1&lang=${encodeURIComponent(locale ?? "en")}`}
					title={t("blocks")}
				/>
			</div>
		</div>
	);
}

/** Puts the project on the board of the nearest micro:bit thing the reader may run programs on. */
function RunButton(props: { readonly workspace: WorkspaceId; readonly folder: string; readonly ready: boolean }) {
	const { t } = useMessages(messages);
	const boards = useThings(props.workspace, { kind: BoardKind });
	const board = boards.kind === "ready" ? boards.rows.at(-1)?.thing : undefined;
	if (board === undefined) {
		return boards.kind === "ready" ? <Text className={styles.hint}>{t("blocksNoBoard")}</Text> : null;
	}
	return <RunOn {...props} board={board} />;
}

function RunOn(props: {
	readonly workspace: WorkspaceId;
	readonly folder: string;
	readonly ready: boolean;
	readonly board: ThingId;
}) {
	const { t } = useMessages(messages);
	const hold = useThing(BoardKind, props.workspace, props.board as never, ["status"]);
	const run = useAction(hold.kind === "ready" ? hold.held : undefined);
	if (hold.kind !== "ready") return null;
	const { status } = hold.held.data;
	const develop = hold.held.can.develop;
	const here = nameOf(status.folder) === nameOf(props.folder);
	const crash = here ? status.crash : null;
	return (
		<>
			<Text className={styles.hint}>
				{run.error ??
					(status.link !== "connected"
						? t(status.link)
						: crash !== null
							? `${crash.message}${crash.line > 0 ? ` (${t("at", nameOf(crash.file), crash.line)})` : ""}`
							: here
								? t("phase", status.phase)
								: "")}
			</Text>
			{develop === undefined ? null : (
				<Button
					density="compact"
					disabled={!props.ready || status.link !== "connected"}
					pending={run.pending}
					onClick={() => void run.run((ctx) => develop.run({ folder: props.folder, seconds: 0 }, ctx))}
				>
					{t("blocksRun")}
				</Button>
			)}
		</>
	);
}

function nameOf(path: string): string {
	return path.split("/").filter(Boolean).pop() ?? path;
}

/** The project as MakeCode takes one, to open in blocks. */
function projectOf(text: ProjectText, name: string) {
	const id = crypto.randomUUID();
	const now = Math.floor(Date.now() / 1000);
	return {
		header: {
			id,
			name,
			path: name,
			meta: {},
			editor: "blocksprj",
			pubId: "",
			pubCurrent: false,
			target: "microbit",
			targetVersion: "9.1.3",
			recentUse: now,
			modificationTime: now,
			cloudUserId: null,
			saveId: null,
		},
		text,
	};
}
