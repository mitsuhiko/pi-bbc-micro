// The plugin's texts people read.

import { microbitPlugin } from "./plugin.ts";

export const messages = microbitPlugin.messages({
	en: {
		kindTitle: "micro:bit",
		view: "Board",
		tickRead: "Watch",
		tickPlay: "Press, stop and reset",
		tickDevelop: "Run programs",
		connecting: "Connecting…",
		unplugged: "Not plugged in",
		connected: "Connected",
		busy: "In use by another program",
		phase: (phase: string) => PHASES[phase] ?? phase,
		by: (name: string) => `started by ${name}`,
		folder: "Program folder",
		folderHint: "~/Development/microbit-playground/hello",
		run: "Run",
		stop: "Stop",
		reset: "Restart",
		press: (button: string) => `Press button ${button}`,
		display: "The board's display",
		change: "Choose program",
		noProgram: "No program yet",
		console: "Console",
		empty: "What the program prints shows up here.",
		plugIn: "Plug the micro:bit into this Pi's computer.",
		clear: "Clear console",
		inputHint: "Type to MicroPython",
		calls: "How it got there",
		blocks: "Blocks",
		blocksLoading: "Opening the blocks…",
		blocksState: (state: string): string =>
			state === "saving"
				? "Saving…"
				: state === "conflict"
					? "These files changed while you were editing."
					: "Saved",
		blocksTheirs: "Show the new version",
		blocksMine: "Keep mine",
		blocksRun: "Run on the micro:bit",
		blocksNoBoard: "Add a micro:bit here to run it",
		blocksNowhere: "This file's folder can't be read.",
		blocksGone: "The file's machine is out of reach.",
		blocksNoText: (name: string) => `${name} is no text.`,
		blocksNotSaved: (name: string) => `${name} could not be saved.`,
		at: (file: string, line: number) => (line > 0 ? `${file}:${line}` : file),
	},
	de: {
		kindTitle: "micro:bit",
		view: "Board",
		tickRead: "Zusehen",
		tickPlay: "Drücken, anhalten, neu starten",
		tickDevelop: "Programme starten",
		connecting: "Verbinde…",
		unplugged: "Nicht angesteckt",
		connected: "Verbunden",
		busy: "Von einem anderen Programm belegt",
		phase: (phase: string) => PHASEN[phase] ?? phase,
		by: (name: string) => `gestartet von ${name}`,
		folder: "Programmordner",
		folderHint: "~/Development/microbit-playground/hello",
		run: "Starten",
		stop: "Anhalten",
		reset: "Neu starten",
		press: (button: string) => `Taste ${button} drücken`,
		display: "Die Anzeige des Boards",
		change: "Programm wählen",
		noProgram: "Noch kein Programm",
		console: "Konsole",
		empty: "Hier steht, was das Programm ausgibt.",
		plugIn: "Stecke den micro:bit an den Computer dieses Pi an.",
		clear: "Konsole leeren",
		inputHint: "An MicroPython schreiben",
		calls: "Wie es dazu kam",
		blocks: "Blöcke",
		blocksLoading: "Öffne die Blöcke…",
		blocksState: (state: string): string =>
			state === "saving"
				? "Speichere…"
				: state === "conflict"
					? "Diese Dateien haben sich geändert, während du daran gearbeitet hast."
					: "Gespeichert",
		blocksTheirs: "Neue Version zeigen",
		blocksMine: "Meine behalten",
		blocksRun: "Auf dem micro:bit starten",
		blocksNoBoard: "Füge hier einen micro:bit hinzu, um es zu starten",
		blocksNowhere: "Der Ordner dieser Datei ist nicht lesbar.",
		blocksGone: "Der Computer mit der Datei ist nicht erreichbar.",
		blocksNoText: (name: string) => `${name} ist kein Text.`,
		blocksNotSaved: (name: string) => `${name} konnte nicht gespeichert werden.`,
		at: (file: string, line: number) => (line > 0 ? `${file}:${line}` : file),
	},
});

const PHASES: Readonly<Record<string, string>> = {
	idle: "Ready",
	building: "Building",
	downloading: "Downloading",
	flashing: "Writing to the board",
	pushing: "Copying files",
	running: "Running",
	finished: "Finished",
	crashed: "Crashed",
	stopped: "Stopped",
	"build-failed": "Didn't build",
};

const PHASEN: Readonly<Record<string, string>> = {
	idle: "Bereit",
	building: "Baue",
	downloading: "Lade herunter",
	flashing: "Schreibe auf das Board",
	pushing: "Kopiere Dateien",
	running: "Läuft",
	finished: "Fertig",
	crashed: "Abgestürzt",
	stopped: "Angehalten",
	"build-failed": "Nicht gebaut",
};
