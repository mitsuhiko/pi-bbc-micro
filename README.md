# micro:bit

Develop for a BBC micro:bit v2 in Pi Roam, together with agents. The board is plugged into the Pi's computer; people and
agents share it: the program on it, its console, its crashes, its buttons.

## What it adds

**micro:bit** (`mitsuhiko.microbit.board`): put one in a project. Its view has Run, Stop, Restart, the board's display
live between its buttons A and B, the last crash with its file and line, and the live console, which takes typing for
MicroPython. Agents get `make`, `status`, `run`, `wait`, `eval`, `press`, `look`, `control` and `inspect`.

## Programs

A program is an ordinary folder:

| In the folder | What happens on Run |
| --- | --- |
| `main.py` | MicroPython: changed `.py` files are copied over serial. MicroPython itself is put on the board when missing. |
| `Cargo.toml` | Rust: `cargo build --release`, then flashed over the debug probe. |
| `pxt.json` | MakeCode, blocks and code in one: compiled here without the network, then flashed. |
| `microbit.toml` | Anything else, such as C: see below. |

```toml
# microbit.toml, every line optional with main.py or Cargo.toml
type = "native"          # or "micropython"
build = "make"           # a shell command
program = "out/game.elf" # what the build makes: ELF or HEX
bin = "game"             # which program, when cargo makes several
files = ["data.txt"]     # more files to copy with MicroPython
```

Start from `examples/python-hello`, `examples/rust-hello` or `examples/blocks-hello`. A Rust program's output comes through RTT
(`rtt-target`, `panic-rtt-target`); `debug = 2` in the release profile gives crashes their file and line.

## Blocks

A MakeCode project is a folder with `pxt.json`, `main.ts` and `main.blocks` (`examples/blocks-hello`). Opening
`main.blocks` from a session's files shows it as blocks, in MakeCode itself: blocks, JavaScript, Python and the
simulator. The folder is the truth: what a person changes is written there, what an agent changes in `main.ts` shows as
blocks at once. When both changed, nothing is written until the person says which to keep.

- The editor is Microsoft's (`pxt-microbit`, MIT), installed from npm once, about 50 MB in `~/.local/share/pi-bbc-micro`,
  as the plugin first loads. This Pi serves it; nothing loads from or goes to Microsoft.
- It runs sealed in an origin of its own, without the Pi's sign-in. The files pass through the person's page.
- Its sounds are left out, as Pi sends files other than text to no other origin.
- Only the extensions built in (core, radio, microphone) work: others need MakeCode's cloud.
- A crash on the board names no line.

## How it works

`toolkit/board.py` (run by `uv`) is the only process that opens the serial port and the debug probe. The server
(`board.ts`) starts it and talks to it in lines of JSON. Buttons are pressed by holding their pins low through the debug
probe, so it works in any program. The display is read the same way: for MicroPython and MakeCode from the memory they keep
their image in (an address of these very builds, `MICROPYTHON_DISPLAY`, `MAKECODE_DISPLAY`), for other programs by sampling the display's pins, which misses
programs that drive them by peripherals alone (CODAL in C++). MicroPython is downloaded once to `~/.local/share/pi-bbc-micro`.

Needs `uv` and `node` with `npm`; for Rust also `cargo` and `rustup target add thumbv7em-none-eabihf`.

If flashing keeps failing or the board drops off USB, unplug it for ten seconds; then try another cable or port.

## Develop

```sh
npm install --ignore-scripts
npm run format && npm run check && npm test
```

The tests use a stand-in for the toolkit and need no board. Pictures of the view, to look at in `/tmp/pi-roam-shots`:

```sh
PI_ROAM_BROWSER_TESTS=1 CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm test
```

A change to `toolkit/board.py` takes effect by itself a few seconds after it is saved.

## License

MIT, see `LICENSE`. MicroPython and MakeCode are not part of this repository: the plugin downloads them, each under its
own license (both MIT).
