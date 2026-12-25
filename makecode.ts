// MakeCode for the micro:bit on the server: Microsoft's block editor (MIT), installed once from npm
// (`toolkit/makecode.mjs`) and served by this Pi itself, so blocks work offline and nothing goes to Microsoft.
//
// The editor runs sealed: its pages are sandboxed by their CSP into an origin of their own, so neither it nor a project's
// code in its simulator reaches the Pi's sign-in, storage or objects, and they load from this route alone. Requests of
// such an origin carry no sign-in, so the route answers anyone (`crossSite`): it serves only the public editor. A
// project's files never come here: the viewer (`blocks-view.tsx`) reads and writes them as the person and hands them
// to the frame by messages.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, type FacetHost, type PiRoamPrincipal, reportError } from "@earendil-works/pi-roam/v1";
import { Http, type HttpRequest, type HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { MAKECODE_ROUTE } from "./contract.ts";
import { DATA_DIR, PATH } from "./paths.ts";
import { microbitPlugin } from "./plugin.ts";

/** Where the editor is; the version is `toolkit/makecode.mjs`'s, the number after it this plugin's layout of it. */
export const EDITOR = path.join(DATA_DIR, "makecode-9.1.3-1");

let installing: Promise<void> | undefined;

/** The editor there, installed first when it isn't (once at a time; a failure is tried again at the next ask). */
export function editorReady(): Promise<void> {
	if (existsSync(EDITOR)) return Promise.resolve();
	installing ??= (async () => {
		await mkdir(DATA_DIR, { recursive: true });
		await new Promise<void>((resolve, reject) =>
			execFile(
				"node",
				[pluginFile("toolkit/makecode.mjs"), EDITOR, MAKECODE_ROUTE],
				{ env: { ...process.env, PATH }, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 },
				(error, _out, stderr) =>
					error === null
						? resolve()
						: reject(new Error(`the MakeCode editor could not be installed: ${stderr.slice(-600)}`)),
			),
		);
	})().finally(() => {
		installing = undefined;
	});
	return installing;
}

/** The editor's text files by extension. */
const TYPES: Readonly<Record<string, string>> = {
	".js": "text/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".hex": "text/plain",
};

/** Serves the editor on `host` and installs it in the background when it isn't there yet. */
export function serveMakeCode(host: FacetHost<PiRoamPrincipal>, install = true): void {
	if (install) editorReady().catch((error) => reportError("microbit: installing MakeCode", error));
	contribute(host, microbitPlugin.id("makecode"), (self) => {
		self.contribute(Http, {
			csp: { "frame-src": ["'self'"] },
			routes: { [`GET ${MAKECODE_ROUTE}/*`]: { handler: answer, crossSite: true } },
		});
	});
}

async function answer(request: HttpRequest): Promise<HttpResponse> {
	const name = request.params["*"] || "index.html";
	const file = path.join(EDITOR, name);
	// Inside the folder, which holds no links (`toolkit/makecode.mjs` lays out plain files).
	if (!file.startsWith(EDITOR + path.sep)) return { kind: "error", status: 400 };
	if (!existsSync(EDITOR)) return { kind: "error", status: 503 };
	const headers = { "Access-Control-Allow-Origin": "*", "Cross-Origin-Resource-Policy": "cross-origin" };
	if (path.extname(file) === ".html") {
		if (!existsSync(file)) return { kind: "error", status: 404 };
		const page = (await readFile(file, "utf8")).replace(/<head>/i, (head) => head + SEALED);
		// The simulator is framed by the sealed editor, an origin no rule can name (`*` leaves it out too): it goes
		// without one. It is public and sealed itself, so a frame of it elsewhere gets nothing.
		const simulator = /^sim/.test(path.basename(file));
		const framed = simulator ? "" : `; frame-ancestors 'self' ${request.framer ?? ""}`;
		return {
			kind: "html",
			body: page,
			headers: {
				...headers,
				// In place of Pi's DENY; a value browsers don't know is no rule.
				"X-Frame-Options": simulator ? "ALLOWALL" : "SAMEORIGIN",
				"Content-Security-Policy":
					"sandbox allow-scripts allow-popups allow-modals allow-forms allow-downloads; " +
					`default-src ${request.origin} data: blob: 'unsafe-inline' 'unsafe-eval'${framed}`,
			},
		};
	}
	// Pi refuses a `bytes` answer to another origin, which the sealed editor is: its downloads are no other site's to
	// take. That rule stays: only the editor's own public files go out here, as text: its pictures inside an SVG, its
	// fonts inside the styles naming them. Its sounds don't.
	if (!existsSync(file)) return { kind: "error", status: 404 };
	const extension = path.extname(file);
	const cached = { ...headers, "Cache-Control": "public, max-age=3600" };
	const picture = PICTURES[extension];
	if (picture !== undefined) {
		const body = asSvg(await readFile(file), picture);
		return { kind: "html", body, headers: { ...cached, "Content-Type": "image/svg+xml; charset=utf-8" } };
	}
	const type = TYPES[extension];
	if (type === undefined) return { kind: "error", status: 404 };
	const text = await readFile(file, "utf8");
	const body = extension === ".css" ? await withFonts(text, path.dirname(file)) : text;
	return { kind: "html", body, headers: { ...cached, "Content-Type": `${type}; charset=utf-8` } };
}

/** The editor's pictures by extension. */
const PICTURES: Readonly<Record<string, string>> = { ".png": "image/png", ".gif": "image/gif" };

/** A PNG or GIF as an SVG of its size holding it: a picture that is text. */
export function asSvg(data: Buffer, type: string): string {
	const png = type === "image/png";
	const width = png ? data.readUInt32BE(16) : data.readUInt16LE(6);
	const height = png ? data.readUInt32BE(20) : data.readUInt16LE(8);
	const size = `width="${width}" height="${height}"`;
	return `<svg xmlns="http://www.w3.org/2000/svg" ${size} viewBox="0 0 ${width} ${height}"><image ${size} href="data:${type};base64,${data.toString("base64")}"/></svg>`;
}

/** Styles `css` of folder `folder` with the fonts they name put in place of their addresses. */
async function withFonts(css: string, folder: string): Promise<string> {
	const fonts = new Map<string, string>();
	const named = /url\((["']?)([^"')]+?\.(woff2|ttf))(?:[?#][^"')]*)?\1\)/g;
	for (const [, , address = "", kind] of css.matchAll(named)) {
		const local = address.startsWith(`${MAKECODE_ROUTE}/`)
			? path.join(EDITOR, address.slice(MAKECODE_ROUTE.length))
			: path.join(folder, address);
		if (fonts.has(address) || !local.startsWith(EDITOR + path.sep) || !existsSync(local)) continue;
		fonts.set(address, `url("data:font/${kind};base64,${(await readFile(local)).toString("base64")}")`);
	}
	return css.replace(named, (whole, _quote, address: string) => fonts.get(address) ?? whole);
}

/**
 * What each page gets first, as an origin of its own has no storage, cookies or workers from an address: storage for
 * the page's life, and workers that load their script from inside. Then what of MakeCode's own frame a pane here
 * doesn't need: its logos, sign-in, sharing and Download (the viewer's Run puts the program on the board).
 */
const SEALED = `<script>(() => {
	const storage = () => {
		const kept = new Map();
		const api = {
			getItem: (k) => (kept.has(String(k)) ? kept.get(String(k)) : null),
			setItem: (k, v) => { kept.set(String(k), String(v)); },
			removeItem: (k) => { kept.delete(String(k)); },
			clear: () => kept.clear(),
			key: (i) => [...kept.keys()][i] ?? null,
			get length() { return kept.size; },
		};
		return new Proxy(api, {
			get: (t, k) => (k in t ? t[k] : kept.get(String(k))),
			ownKeys: () => [...kept.keys()],
			getOwnPropertyDescriptor: (_t, k) => kept.has(k) ? { value: kept.get(k), enumerable: true, configurable: true } : undefined,
		});
	};
	for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(window, name, { value: storage() });
	Object.defineProperty(document, "cookie", { get: () => "", set: () => {} });
	const Native = Worker;
	const inside = (base) => {
		const load = self.importScripts.bind(self), get = self.fetch, open = XMLHttpRequest.prototype.open;
		self.importScripts = (...all) => load(...all.map((one) => new URL(one, base).href));
		self.fetch = (what, ...rest) => get(typeof what === "string" ? new URL(what, base).href : what, ...rest);
		XMLHttpRequest.prototype.open = function (method, url, ...rest) { return open.call(this, method, new URL(url, base).href, ...rest); };
		self.importScripts(base);
	};
	window.Worker = function (url, options) {
		const code = "(" + inside + ")(" + JSON.stringify(new URL(url, location.href).href) + ")";
		return new Native(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), options);
	};
})()</script><style>
#mainmenu .brand, #mainmenu .ui.item.logo, #mainmenu .ui.item.organization, #mainmenu .sign-in-dropdown,
#mainmenu .share-dropdown, #mainmenu .home-button, #downloadArea, #projectNameArea, .cookiebanner { display: none !important; }
</style>`;
