// Compiles a MakeCode project (`pxt.json`, `main.ts`) for the micro:bit v2 without a browser or the network:
// `node makecode-build.mjs <editor> <project> <hex>`, the editor as `makecode.mjs` installed it. Prints one line of JSON:
// { ok: true } with the program in <hex>, or { ok: false, errors: [{ message, file, line }] }. As Microsoft's own command
// line does it (pxt-mkc): the editor's compiler in a VM context of its own globals. It compiles the project's code, never runs it.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TextDecoder, TextEncoder } from "node:util";
import vm from "node:vm";

const [editor, project, hex] = process.argv.slice(2);
const answer = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const failed = (message, file = "", line = 0) => answer({ ok: false, errors: [{ message, file, line }] });

/** The compiled runtime of each micro:bit variant by its hash, as the editor ships it. */
function runtime(info) {
	const file = path.join(editor, "hexcache", `${info.sha}.hex`);
	if (!/^[0-9a-f]{64}$/.test(info.sha) || !existsSync(file)) return false;
	info.hexinfo = { hex: readFileSync(file, "utf8").split(/\r?\n/) };
	return true;
}

async function build() {
	const text = {};
	for (const name of readdirSync(project))
		if (/\.(ts|json|blocks|jres|asm|cpp|h|md|py)$/.test(name))
			text[name] = readFileSync(path.join(project, name), "utf8");
	if (text["pxt.json"] === undefined) return failed(`no pxt.json in ${project}`);
	const config = JSON.parse(text["pxt.json"]);
	const missing = (config.files ?? []).find((name) => text[name] === undefined && name !== "main.blocks");
	if (missing !== undefined) return failed(`pxt.json lists ${missing}, which isn't there`, "pxt.json");
	text["main.blocks"] ??= ""; // made by the editor from main.ts, not needed here
	const foreign = Object.entries(config.dependencies ?? {}).find(([, version]) => version !== "*");
	if (foreign !== undefined)
		return failed(
			`the extension ${foreign[0]} (${foreign[1]}) isn't built in: only MakeCode's own work offline`,
			"pxt.json",
		);

	const bundle = readFileSync(path.join(editor, "target.js"), "utf8");
	const target = JSON.parse(bundle.slice(bundle.indexOf("{"), bundle.lastIndexOf("}") + 1));
	const quiet = () => {};
	const sandbox = {
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		setImmediate,
		clearImmediate,
		TextEncoder,
		TextDecoder,
		Buffer,
		pxtTargetBundle: target,
		scriptText: {},
		console: { log: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet },
	};
	sandbox.global = sandbox;
	target.compile.keepCppFiles = true;
	sandbox.eval = (code) => vm.runInContext(code, context); // the compiler loads its parts so
	const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
	const run = (code) => vm.runInContext(code, context);
	vm.runInContext(readFileSync(path.join(editor, "pxtworker.js"), "utf8"), context, { filename: "pxtworker.js" });
	const kept = new Map();
	sandbox.host = {
		cacheGet: async (key) => kept.get(key) ?? null,
		cacheSet: async (key, value) => void kept.set(key, value),
		httpRequestAsync: async ({ url }) => {
			throw new Error(`needs the network: ${url}`);
		},
		pkgOverrideAsync: async () => null,
	};
	run("pxt.setupSimpleCompile(host); pxt.packagesConfigAsync = () => Promise.resolve({}); pxt.setHwVariant('')");
	// It would pack the source into the program with a library that isn't here; the source is on disk.
	run("pxt.lzmaCompressAsync = () => Promise.resolve(new Uint8Array(0))");
	sandbox.text = text;
	const options = await run("pxt.simpleGetCompileOptionsAsync(text, { native: true })");
	for (const info of [options.extinfo, ...(options.otherMultiVariants ?? []).map((one) => one.extinfo)])
		if (info?.sha && !runtime(info))
			return failed(
				"this combination of extensions needs MakeCode's cloud compiler; remove the last one added",
				"pxt.json",
			);
	sandbox.options = options;
	const result = run("pxtc.service.performOperation('compile', { options })");
	if (result.errorMessage) return failed(result.errorMessage);
	const errors = (result.diagnostics ?? []).filter((one) => one.category === 1);
	if (errors.length > 0 || !result.success) {
		const said = (text) => (typeof text === "string" ? text : text.messageText);
		return answer({
			ok: false,
			errors: errors.map((e) => ({ message: said(e.messageText), file: e.fileName, line: e.line + 1 })),
		});
	}
	const out = result.outfiles;
	if (process.env.MAKECODE_LIST)
		console.error(
			Object.keys(out)
				.map((k) => `${k} ${out[k].length}`)
				.join("\n"),
		);
	const program = out["mbcodal-binary.hex"] ?? out["binary.hex"];
	if (program === undefined) return failed("MakeCode made no program");
	writeFileSync(hex, program);
	answer({ ok: true });
}

await build().catch((error) => failed(String(error?.stack ?? error).slice(0, 2000)));
