// Installs Microsoft MakeCode for the micro:bit (MIT, npm `pxt-microbit`) as static files this Pi serves itself:
// `node makecode.mjs <folder> <route>`. The npm package holds the built editor, simulator and compiled runtime; its own
// packager (`pxt staticpkg`) lays them out for a route, but expects its source tree: the patches below make it do with
// what the package has. Made in a folder beside and moved into place whole.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export const VERSION = "9.1.3";

const [folder, route] = process.argv.slice(2);
const work = `${folder}.work`;
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
writeFileSync(path.join(work, "package.json"), '{ "private": true }');
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", `pxt-microbit@${VERSION}`], work);

const target = path.join(work, "node_modules", "pxt-microbit");
const cli = path.join(work, "node_modules", "pxt-core", "built", "pxt.js");
mkdirSync(path.join(target, "node_modules"), { recursive: true });
for (const name of ["pxt-core", "pxt-common-packages"])
	symlinkSync(path.join("..", "..", name), path.join(target, "node_modules", name));

mkdirSync(path.join(target, "public"), { recursive: true }); // looked for, never there

let code = readFileSync(cli, "utf8");
/** Replaces `from`, which must be there once: another version may need another patch. */
const patch = (from, to) => {
	if (code.split(from).length !== 2) throw new Error(`pxt changed: ${from}`);
	code = code.replace(from, () => to);
};
// Built already.
patch("    await internalBuildTargetAsync({ packaged: true });\n    if (ghpages)", "    if (ghpages)");
// Pictures of the home screen that the package leaves out.
patch(
	"function uploadedArtFileCdnUrl(fn) {",
	'function uploadedArtFileCdnUrl(fn) {\n    if (fn && !/^(https?|data):/.test(fn) && !fs.existsSync("docs/" + fn)) return fn;',
);
patch(
	"    const maxSize = checkFileSize(opts.fileList);",
	"    opts.fileList = opts.fileList.filter((f) => fs.existsSync(f));\n    const maxSize = checkFileSize(opts.fileList);",
);
// The pages of its documentation.
patch(".then(() => renderDocs(builtPackaged, localDir));", ";");
writeFileSync(cli, code);

const packaged = path.join(work, "out");
const out = path.join(packaged, route); // it lays the files out below their route
run(process.execPath, [cli, "staticpkg", "--route", route, "--no-appcache", "--output", packaged], target);
if (!existsSync(path.join(out, "index.html"))) throw new Error("pxt packaged no editor");
cpSync(path.join(target, "LICENSE.txt"), path.join(out, "LICENSE.txt"));
rmSync(folder, { recursive: true, force: true });
renameSync(out, folder);
rmSync(work, { recursive: true, force: true });
