// The board on the page: the kind's title, icon and one view, and its texts.
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { BuildIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { fileViewer } from "@earendil-works/pi-roam/v1/web/files";
import { BlocksViewer } from "./blocks-view.tsx";
import { BOARD_READ, BoardScreen } from "./board-view.tsx";
import { BoardKind, BoardView } from "./contract.ts";
import { messages } from "./messages.ts";
import { microbitPlugin } from "./plugin.ts";

export default defineFacet((_host, self) => {
	thingPage(self, BoardKind, {
		title: messages.message("kindTitle"),
		icon: BuildIcon,
		views: [
			{ id: BoardView, title: messages.message("view"), area: "main", component: BoardScreen, read: BOARD_READ },
		],
	});
	fileViewer(self, {
		viewer: microbitPlugin.id("blocks"),
		title: messages.message("blocks"),
		extensions: ["blocks"],
		holds: "text",
		component: BlocksViewer,
	});
	self.contribute(Translations, messages.translations);
});
