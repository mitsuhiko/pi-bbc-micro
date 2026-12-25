# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["pyocd==0.45.0", "pyserial==3.5", "pyelftools"]
# ///
"""The one process that talks to the micro:bit v2: serial (MicroPython) and SWD (everything else).

JSON lines. A request on stdin is {"id": n, "cmd": name, ...args}; its answer {"id": n, "ok": true, ...} or
{"id": n, "ok": false, "error": text}. Events have no id: {"event": "link" | "output" | "phase" | "ended", ...}.
Commands run one at a time; `cancel` and `input` act at once. Ends when stdin closes.
"""

import bisect
import glob
import json
import logging
import math
import os
import queue
import re
import struct
import subprocess
import sys
import threading
import time
import tomllib
import traceback
import urllib.request

import serial
from serial.tools import list_ports

logging.disable(logging.CRITICAL)

OUT = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
os.dup2(2, 1)  # whatever a library prints goes to stderr, not into the protocol
OUT_LOCK = threading.Lock()

DATA = os.path.expanduser("~/.local/share/pi-bbc-micro")
MICROPYTHON = "2.1.1"
MICROPYTHON_URL = (
    "https://github.com/microbit-foundation/micropython-microbit-v2/releases/download/"
    f"v{MICROPYTHON}/micropython-microbit-v{MICROPYTHON}.hex"
)
NVMC = 0x4001E000  # the flash controller
RAM, RAM_END = 0x20000000, 0x20020000
GPIO = {0: 0x50000000, 1: 0x50000300}
# Buttons are active low with external pull-ups: driving the pin low reads as a press, whatever the program is.
BUTTONS = {"a": (0, 14), "b": (0, 23)}


# The 5x5 display: a LED is lit while its row's pin is high and its column's low, one row after another.
LED_ROWS = [(0, 21), (0, 22), (0, 15), (0, 24), (0, 19)]
LED_COLUMNS = [(0, 28), (0, 11), (0, 31), (1, 5), (0, 30)]
# Where MicroPython's build (`MICROPYTHON`) keeps the pointer to what its display shows: a 5x5 image, a byte per LED.
# Found by showing a known image and searching RAM; another build needs it found again.
MICROPYTHON_DISPLAY = 0x20002D1C
# The same for MakeCode's compiled runtime (`makecode.mjs`'s version), whatever the project.
MAKECODE_DISPLAY = 0x20002D2C


class Fail(Exception):
    pass


class Cancelled(Exception):
    pass


def send(message):
    with OUT_LOCK:
        OUT.write(json.dumps(message) + "\n")
        OUT.flush()


def phase(name, detail="", crash=None):
    send({"event": "phase", "phase": name, "detail": detail, "crash": crash})


# ---------------------------------------------------------------- symbols


class Elf:
    """Addresses of a program to function, file and line."""

    def __init__(self, path):
        from elftools.elf.elffile import ELFFile

        self.functions, self.symbols, self.lines, self.code = [], {}, [], []
        self.inlined = []  # (start, end, file, line) of calls the compiler put in place, in the program's own units
        with open(path, "rb") as handle:
            elf = ELFFile(handle)
            self.code = [
                (s["sh_addr"], s.data())
                for s in elf.iter_sections()
                if s["sh_flags"] & 4 and s["sh_type"] == "SHT_PROGBITS"
            ]
            table = elf.get_section_by_name(".symtab")
            for symbol in table.iter_symbols() if table else ():
                self.symbols[symbol.name] = symbol["st_value"]
                if symbol["st_info"]["type"] == "STT_FUNC" and symbol["st_size"]:
                    start = symbol["st_value"] & ~1
                    self.functions.append((start, start + symbol["st_size"], symbol.name))
            self.functions.sort()
            if elf.has_dwarf_info():
                self._read_lines(elf.get_dwarf_info())
        self.lines.sort(key=lambda row: row[0])
        self.starts = [row[0] for row in self.lines]

    def _read_lines(self, dwarf):
        for unit in dwarf.iter_CUs():
            program = dwarf.line_program_for_CU(unit)
            if program is None:
                continue
            top = unit.get_top_DIE().attributes
            base = top["DW_AT_comp_dir"].value.decode() if "DW_AT_comp_dir" in top else ""
            header, version = program.header, program.header.version
            files, folders = header["file_entry"], header["include_directory"]

            def name_of(index):
                entry = files[index if version >= 5 else index - 1]
                folder = b""
                if version >= 5:
                    folder = folders[entry.dir_index]
                elif entry.dir_index:
                    folder = folders[entry.dir_index - 1]
                folder = folder if isinstance(folder, bytes) else folder.DW_LNCT_path
                return os.path.normpath(os.path.join(base, folder.decode(), entry.name.decode()))

            if not base.startswith("/rustc/") and "/.cargo/" not in base:
                self._read_inlined(dwarf, unit, name_of)
            names, previous, live = {}, None, True
            for entry in program.get_entries():
                state = entry.state
                if state is None:
                    continue
                if previous is None:
                    # Code the linker left out keeps its lines, moved to address 0: they are no one's.
                    live = self.function(state.address) is not None
                if live and previous is not None and state.address > previous.address:
                    if previous.file not in names:
                        try:
                            names[previous.file] = name_of(previous.file)
                        except (IndexError, AttributeError):
                            names[previous.file] = ""
                    self.lines.append((previous.address, state.address, names[previous.file], previous.line))
                previous = None if state.end_sequence else state

    def _read_inlined(self, dwarf, unit, name_of):
        ranges = dwarf.range_lists()
        for die in unit.iter_DIEs():
            if die.tag != "DW_TAG_inlined_subroutine" or "DW_AT_call_line" not in die.attributes:
                continue
            at, spans = die.attributes, []
            if "DW_AT_low_pc" in at and "DW_AT_high_pc" in at:
                low, high = at["DW_AT_low_pc"].value, at["DW_AT_high_pc"]
                spans.append((low, high.value if high.form == "DW_FORM_addr" else low + high.value))
            elif "DW_AT_ranges" in at and ranges is not None:
                top = unit.get_top_DIE().attributes
                start = top["DW_AT_low_pc"].value if "DW_AT_low_pc" in top else 0
                for entry in ranges.get_range_list_at_offset(at["DW_AT_ranges"].value, unit):
                    if hasattr(entry, "base_address"):
                        start = entry.base_address
                    else:
                        offset = 0 if getattr(entry, "is_absolute", False) else start
                        spans.append((entry.begin_offset + offset, entry.end_offset + offset))
            try:
                file = name_of(at["DW_AT_call_file"].value)
            except (IndexError, AttributeError, KeyError):
                continue
            self.inlined += [(low, high, file, at["DW_AT_call_line"].value) for low, high in spans if low]

    def function(self, address):
        index = bisect.bisect_right(self.functions, (address, 1 << 40, "")) - 1
        if index >= 0 and address < self.functions[index][1]:
            return self.functions[index][2]
        return None

    def line(self, address):
        index = bisect.bisect_right(self.starts, address) - 1
        if index >= 0 and address < self.lines[index][1]:
            return self.lines[index][2], self.lines[index][3]
        return "", 0

    def after_call(self, address):
        """Whether the instruction before `address` is a call (BL or BLX): then it can be a return address."""
        for start, data in self.code:
            at = address - start
            if 4 <= at <= len(data):
                first, second = struct.unpack_from("<HH", data, at - 4)
                return (first & 0xF800 == 0xF000 and second & 0xD000 == 0xD000) or second & 0xFF87 == 0x4780
        return False

    def frame(self, address, folder):
        def own(name):
            return bool(folder) and name.startswith(folder + os.sep) and f"{os.sep}target{os.sep}" not in name

        file, line = self.line(address)
        if not own(file):
            # Library code inside one of the program's functions: say the program's line that called it.
            calls = [c for c in self.inlined if c[0] <= address < c[1] and own(c[2])]
            if calls:
                _low, _high, file, line = min(calls, key=lambda c: c[1] - c[0])
        mine = own(file)
        name = demangle(self.function(address) or "")
        return {"address": f"0x{address:08x}", "function": name, "file": file, "line": line, "mine": mine}


def demangle(name):
    if not name.startswith(("_R", "_Z")):
        return name
    try:
        done = subprocess.run(["c++filt", "-_", name], capture_output=True, text=True, timeout=5)
        plain = done.stdout.strip()
        if plain == name:
            done = subprocess.run(["c++filt", "-n", name], capture_output=True, text=True, timeout=5)
            plain = done.stdout.strip()
        return re.sub(r"::h[0-9a-f]{16}$", "", plain) or name
    except (OSError, subprocess.SubprocessError):
        return name


def image_of(path):
    """A program file as whole 4 KiB flash pages by address, and its words for the chip's settings (UICR)."""
    from intelhex import IntelHex

    parts = []
    with open(path, "rb") as handle:
        if handle.read(4) == b"\x7fELF":
            from elftools.elf.elffile import ELFFile

            for segment in ELFFile(handle).iter_segments():
                if segment["p_type"] == "PT_LOAD" and segment["p_filesz"]:
                    parts.append((segment["p_paddr"], segment.data()))
        else:
            image = IntelHex(path)
            parts = [(start, image.tobinstr(start, end - 1)) for start, end in image.segments()]
    pages, settings = {}, {}
    for start, data in parts:
        for offset, byte in enumerate(data):
            address = start + offset
            if address < 0x80000:
                pages.setdefault(address & ~0xFFF, bytearray(b"\xff" * 4096))[address & 0xFFF] = byte
            elif 0x10001000 <= address < 0x10002000:
                word = settings.setdefault(address & ~3, 0xFFFFFFFF)
                shift = (address & 3) * 8
                settings[address & ~3] = word & ~(0xFF << shift) | byte << shift
            else:
                raise Fail(f"the program has data at 0x{address:08x}, outside the chip's 512 KB of flash")
    return pages, settings


# ---------------------------------------------------------------- the board


class Board:
    def __init__(self):
        self.port = None  # serial.Serial
        self.session = None  # pyocd's
        self.swd = threading.RLock()
        self.buffer = bytearray()  # serial input while a command reads it itself
        self.quiet = False
        self.arrived = threading.Condition()
        self.cancelled = threading.Event()
        self.runtime = "unknown"  # micropython | native | unknown
        self.elf = None
        self.folder = ""
        self.rtt = None
        self.text = ""  # this run's output
        self.last_link = None
        self.fault_seen = False
        self.leds = ""  # what the display shows: 25 digits, 0 off to 9, row by row; "" unknown
        self.missed = [False] * 5  # rows of the display the last sample didn't see on
        self.makecode = False  # the native program is a MakeCode project
        self.frames = None  # while a command collects them: [(time, leds)]
        self.examined = False  # whether what is on a board just plugged in was looked at
        self.released = 0.0  # when the last press ended
        self.busy = False  # a command is running
        self.state = "idle"

    def phase(self, name, detail="", crash=None):
        self.state = name
        phase(name, detail, crash)

    def monitor(self):
        """Notices a program that crashes or ends while no command is waiting for it."""
        while True:
            time.sleep(0.2)
            if self.busy or self.state != "running":
                continue
            try:
                crash = self.crashed()
                if self.busy or self.state != "running":
                    continue
                if crash:
                    self.phase("crashed", self.folder, crash)
                elif self.runtime == "micropython" and self.text.endswith("\n>>> "):
                    self.phase("finished", self.folder)
            except Exception as error:  # noqa: BLE001
                print("monitor:", error, file=sys.stderr)

    # -- link

    def watch(self):
        while True:
            try:
                self._watch_once()
            except Exception as error:  # noqa: BLE001 - the watcher must outlive a cable pulled at any point
                print("watch:", error, file=sys.stderr)
            time.sleep(1)

    def _watch_once(self):
        found = next((p for p in list_ports.comports() if p.vid == 0x0D28 and p.pid == 0x0204), None)
        if found is None:
            if self.port is not None or self.session is not None:
                self.drop()
            self.link("unplugged", "")
            return
        if self.port is None:
            try:
                port = serial.Serial(found.device, 115200, timeout=0.1, exclusive=True)
            except (OSError, serial.SerialException) as error:
                self.link("busy", f"another program has the serial port open: {error}")
                return
            self.port = port
            threading.Thread(target=self.read_serial, args=(port,), daemon=True).start()
        self.link("connected", "", found.device, found.serial_number or "")

    def link(self, state, problem, device="", serial_number=""):
        now = {
            "event": "link",
            "link": state,
            "problem": problem,
            "port": device,
            "serial": serial_number,
            "runtime": self.runtime,
        }
        if now != self.last_link:
            self.last_link = now
            send(now)

    def drop(self):
        port, self.port = self.port, None
        self.cancelled.set()
        try:
            if port:
                port.close()
        except OSError:
            pass
        with self.swd:
            self.close_swd()
        self.rtt = None
        self.runtime = "unknown"
        self.examined = False
        self.show_leds("")

    def read_serial(self, port):
        while self.port is port:
            try:
                data = port.read(max(1, port.in_waiting))
            except (OSError, serial.SerialException, TypeError):
                break
            if not data:
                continue
            if not self.quiet:
                time.sleep(0.02)  # a line at a time rather than letters
                try:
                    data += port.read(port.in_waiting)
                except (OSError, serial.SerialException, TypeError):
                    break
            with self.arrived:
                if self.quiet:
                    self.buffer += data
                else:
                    self.emit(data.decode("utf-8", "replace"), "serial")
                self.arrived.notify_all()

    def emit(self, text, source):
        if self.makecode and self.runtime == "native":
            text = re.sub(r" +\r\n", "\r\n", text)  # MakeCode fills its lines up to 32 characters
        self.text = (self.text + text)[-200_000:]
        send({"event": "output", "text": text, "source": source})

    def serial_port(self):
        deadline = time.time() + 5
        while self.port is None and time.time() < deadline:
            time.sleep(0.1)
        if self.port is None:
            raise Fail("no micro:bit is connected (or another program has its serial port open)")
        return self.port

    # -- SWD

    def target(self):
        if self.session is None:
            from pyocd.core.helpers import ConnectHelper
            from pyocd.probe.pydapaccess.interface.interface import Interface

            # The probe now and then loses an answer. Any takes milliseconds: try again soon, not after 10 seconds.
            Interface.DEFAULT_USB_TIMEOUT_S = 2
            Interface.DEFAULT_USB_TIMEOUT_MS = 2000
            session = ConnectHelper.session_with_chosen_probe(
                blocking=False,
                return_first=True,
                target_override="nrf52833",
                connect_mode="attach",
                frequency=4_000_000,
                resume_on_disconnect=True,
                hide_programming_progress=True,
            )
            if session is None:
                raise Fail("no micro:bit debug probe found")
            session.open()
            self.session = session
        return self.session.target

    def close_swd(self):
        session, self.session = self.session, None
        if session is not None:
            try:
                session.close()
            except Exception:  # noqa: BLE001 - the probe may be gone
                pass

    def flash(self, path):
        """Puts the program on the chip: only the pages that differ, each read back."""
        pages, settings = image_of(path)
        with self.swd:
            self.rtt = None
            for attempt in range(3):
                try:
                    self._flash_pages(pages, settings)
                    return
                except Exception as error:  # noqa: BLE001 - a transfer may fail: connect anew and go on where it was
                    print("flash:", type(error).__name__, error, file=sys.stderr)
                    self.close_swd()
                    if attempt == 2 or isinstance(error, Fail) or self.cancelled.is_set():
                        said = f"{error or type(error).__name__}"
                        raise Fail(
                            f"flashing failed: {said}. If it keeps failing, plug the board straight into the computer "
                            "with another cable (a hub or a charging cable is often the cause)"
                        ) from error
                    time.sleep(1)

    def _flash_pages(self, pages, settings):
        target = self.target()
        target.reset_and_halt()

        def ready():
            deadline = time.time() + 1
            while not target.read32(NVMC + 0x400) & 1:
                if time.time() > deadline:
                    raise OSError("the flash stayed busy")

        try:
            for count, (address, data) in enumerate(sorted(pages.items())):
                if self.cancelled.is_set():
                    raise Fail("cancelled")
                if count % 16 == 0:
                    self.phase("flashing", f"{count * 100 // len(pages)}%")
                words = list(struct.unpack("<1024I", data))
                if target.read_memory_block32(address, 1024) == words:
                    continue
                target.write32(NVMC + 0x504, 2)  # allow erasing
                target.write32(NVMC + 0x508, address)
                ready()
                target.write32(NVMC + 0x504, 1)  # allow writing
                target.write_memory_block32(address, words)
                ready()
                target.write32(NVMC + 0x504, 0)
                if target.read_memory_block32(address, 1024) != words:
                    raise OSError(f"page 0x{address:05x} did not read back as written")
            for address, value in settings.items():
                now = target.read32(address)
                if now == value:
                    continue
                if now & value != value:
                    raise Fail(f"the chip's setting at 0x{address:08x} is 0x{now:08x}, the program wants 0x{value:08x}")
                target.write32(NVMC + 0x504, 1)
                target.write32(address, value)
                ready()
        finally:
            try:
                target.write32(NVMC + 0x504, 0)
            except Exception:  # noqa: BLE001 - the first failure is the one to tell
                pass

    # -- MicroPython's raw REPL

    def read_until(self, mark, timeout):
        deadline = time.time() + timeout
        with self.arrived:
            while True:
                at = self.buffer.find(mark)
                if at >= 0:
                    head = bytes(self.buffer[:at])
                    del self.buffer[: at + len(mark)]
                    return head
                left = deadline - time.time()
                if left <= 0:
                    raise Fail(f"MicroPython did not answer (got {bytes(self.buffer[-80:])!r})")
                self.arrived.wait(left)

    def enter_repl(self, timeout=2.0):
        port = self.serial_port()
        with self.arrived:
            self.quiet = True
            self.buffer.clear()
        for attempt in range(3):
            port.write(b"\r\x03\x03")
            time.sleep(0.1)
            with self.arrived:
                self.buffer.clear()
            port.write(b"\r\x01")
            try:
                self.read_until(b"raw REPL; CTRL-B to exit\r\n>", timeout)
                self.runtime = "micropython"
                return
            except Fail:
                if attempt == 2:
                    raise

    def leave_repl(self):
        if self.port:
            try:
                self.port.write(b"\r\x02")
                time.sleep(0.15)
            except (OSError, serial.SerialException):
                pass
        with self.arrived:
            self.buffer.clear()
            self.quiet = False

    def execute(self, code, timeout=10):
        port = self.serial_port()
        data = code.encode()
        for at in range(0, len(data), 64):  # the board's receive buffer is small
            port.write(data[at : at + 64])
            time.sleep(0.006)
        port.write(b"\x04")
        self.read_until(b"OK", 5)
        out = self.read_until(b"\x04", timeout).decode("utf-8", "replace")
        error = self.read_until(b"\x04", 5).decode("utf-8", "replace")
        self.read_until(b">", 5)
        return out, error

    def must(self, code, timeout=10):
        out, error = self.execute(code, timeout)
        if error:
            raise Fail(error.strip().splitlines()[-1])
        return out

    def ensure_micropython(self):
        if self.runtime != "native":
            try:
                self.enter_repl(1.0)
                return False
            except Fail:
                pass
            finally:
                pass
        self.leave_repl()
        path = os.path.join(DATA, f"micropython-{MICROPYTHON}.hex")
        if not os.path.exists(path):
            self.phase("downloading", "MicroPython")
            os.makedirs(DATA, exist_ok=True)
            with urllib.request.urlopen(MICROPYTHON_URL, timeout=60) as answer:
                data = answer.read()
            with open(path + ".part", "wb") as handle:
                handle.write(data)
            os.replace(path + ".part", path)
        self.phase("flashing", "MicroPython")
        self.flash(path)
        with self.swd:
            self.target().set_vector_catch(0)
            self.target().reset()
        self.elf = None
        time.sleep(1.5)
        self.enter_repl()
        return True

    # -- running

    def push_python(self, folder, fresh):
        files = {}
        for path in sorted(glob.glob(os.path.join(folder, "*"))):
            name = os.path.basename(path)
            if os.path.isfile(path) and (name.endswith(".py") or name in fresh):
                with open(path, "rb") as handle:
                    files[name] = handle.read()
        if "main.py" not in files:
            raise Fail(f"no main.py in {folder}")
        for name, data in files.items():
            if name.endswith(".py"):
                try:
                    compile(data, os.path.join(folder, name), "exec")
                except SyntaxError as error:
                    raise BuildFailed(
                        f'  File "{name}", line {error.lineno}\nSyntaxError: {error.msg}',
                        {"message": f"SyntaxError: {error.msg}", "file": os.path.join(folder, name), "line": error.lineno or 0},
                    ) from error
        self.phase("pushing", folder)
        self.ensure_micropython()
        have = self.must(
            "import os\n"
            "def _h(n):\n"
            " h=5381\n"
            " with open(n,'rb') as f:\n"
            "  while True:\n"
            "   b=f.read(128)\n"
            "   if not b: return h\n"
            "   for c in b: h=(h*33+c)&0x3fffffff\n"
            "for n in os.listdir(): print(n, os.size(n), _h(n))\n",
            30,
        )
        there = {}
        for line in have.splitlines():
            name, size, digest = line.rsplit(" ", 2)
            there[name] = (int(size), int(digest))
        wrote = []
        for name in there:
            if name not in files:
                self.must(f"os.remove({name!r})")
        for name, data in files.items():
            digest = 5381
            for byte in data:
                digest = (digest * 33 + byte) & 0x3FFFFFFF
            if there.get(name) == (len(data), digest):
                continue
            self.must(f"f=open({name!r},'wb')\nw=f.write")
            for at in range(0, len(data), 96):
                self.must(f"w({data[at : at + 96]!r})")
            self.must("f.close()")
            wrote.append(name)
        self.folder, self.elf, self.rtt = folder, None, None
        self.text = ""
        # Out of the raw REPL, then a soft reset: main.py runs from the start.
        self.port.write(b"\r\x02")
        self.read_until(b">>> ", 3)
        with self.arrived:
            self.buffer.clear()
            self.quiet = False
        self.port.write(b"\x04")
        return wrote

    def build(self, folder, config):
        command = config.get("build")
        if os.path.exists(os.path.join(folder, "Cargo.toml")) and not command:
            self.phase("building", "cargo build --release")
            done = self.shell(["cargo", "build", "--release", "--message-format=json-diagnostic-rendered-ansi"], folder)
            made, errors = [], []
            for line in done.stdout.splitlines():
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if message.get("reason") == "compiler-artifact" and message.get("executable"):
                    made.append(message["executable"])
                elif message.get("reason") == "compiler-message" and message["message"]["level"].startswith("error"):
                    errors.append(message["message"])
            if done.returncode != 0:
                said = "\n".join(re.sub(r"\x1b\[[0-9;]*m", "", e["rendered"]) for e in errors) or done.stderr
                span = next((s for e in errors for s in e["spans"] if s["is_primary"]), None)
                raise BuildFailed(
                    said[-20_000:],
                    {
                        "message": errors[0]["message"] if errors else "cargo build failed",
                        "file": os.path.normpath(os.path.join(folder, span["file_name"])) if span else "",
                        "line": span["line_start"] if span else 0,
                    },
                )
            wanted = config.get("bin")
            if wanted:
                made = [one for one in made if os.path.basename(one) == wanted]
            if len(made) != 1:
                raise Fail(f"expected one program from cargo, got {len(made)}: set `bin` in microbit.toml")
            return made[0]
        if command:
            self.phase("building", command)
            done = self.shell(["/bin/sh", "-c", command], folder)
            if done.returncode != 0:
                said = (done.stdout + done.stderr)[-20_000:]
                raise BuildFailed(said, {"message": "the build failed", "file": "", "line": 0})
        program = config.get("program")
        if not program:
            raise Fail("microbit.toml needs `program`: the ELF (or HEX) file the build makes")
        return os.path.join(folder, program)

    def shell(self, argv, folder):
        try:
            process = subprocess.Popen(
                argv, cwd=folder, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, text=True
            )
        except OSError as error:
            raise Fail(f"could not run {argv[0]}: {error}") from error
        while True:
            try:
                out, err = process.communicate(timeout=0.2)
                return subprocess.CompletedProcess(argv, process.returncode, out, err)
            except subprocess.TimeoutExpired:
                if self.cancelled.is_set():
                    process.kill()
                    raise Cancelled() from None

    def push_native(self, folder, config):
        program = self.build(folder, config)
        with open(program, "rb") as handle:
            is_elf = handle.read(4) == b"\x7fELF"
        elf = Elf(program) if is_elf else None
        self.phase("flashing", os.path.basename(program))
        self.flash(program)
        self.runtime, self.elf, self.folder, self.text = "native", elf, folder, ""
        self.makecode = False
        self.start_native()
        return [os.path.basename(program)]

    def push_makecode(self, folder, editor):
        self.phase("building", "MakeCode")
        program = os.path.join(DATA, "makecode.hex")
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "makecode-build.mjs")
        done = self.shell(["node", script, editor, folder, program], folder)
        try:
            answer = json.loads(done.stdout.splitlines()[-1])
        except (IndexError, ValueError):
            raise Fail(f"MakeCode's compiler failed: {done.stderr[-600:]}") from None
        if not answer["ok"]:
            errors = answer["errors"] or [{"message": "MakeCode made no program", "file": "", "line": 0}]
            said = "\n".join(f"{e['file']}:{e['line']}: {e['message']}" if e["file"] else e["message"] for e in errors)
            first = errors[0]
            file = os.path.join(folder, first["file"]) if first["file"] else ""
            raise BuildFailed(said, {"message": first["message"], "file": file, "line": first["line"]})
        self.phase("flashing", os.path.basename(folder))
        self.flash(program)
        self.runtime, self.elf, self.folder, self.text = "native", None, folder, ""
        self.makecode = True
        self.start_native()
        return [os.path.basename(folder)]

    def start_native(self):
        from pyocd.core.target import Target

        with self.swd:
            target = self.target()
            target.reset_and_halt()
            self.rtt = self.elf.symbols.get("_SEGGER_RTT") if self.elf else None
            if self.rtt:
                target.write_memory_block8(self.rtt, [0] * 16)  # RAM outlives a reset: forget the last run's log
            target.set_vector_catch(Target.VectorCatch.HARD_FAULT)
            self.fault_seen = False
            target.resume()

    def poll(self):
        """Follows the running program over SWD: its log (RTT's up channel 0), a fault, and what the display shows."""
        failed = 0
        while True:
            time.sleep(0.05)
            if self.port is None or (self.session is None and self.busy):
                continue
            try:
                with self.swd:
                    if self.port is None:
                        continue
                    target = self.target()
                    if self.runtime == "unknown" and not self.examined:
                        self.examine(target)
                    if self.runtime == "native":
                        data = self._read_rtt(target) if self.rtt else b""
                        if data:
                            self.emit(data.decode("utf-8", "replace"), "rtt")
                        if target.is_halted():
                            if not self.fault_seen and target.read_core_register("ipsr") == 3:
                                self.fault_seen = True
                            continue  # a halted display stands at one row: keep the last whole picture
                        # MakeCode drives the display by the chip's peripherals: its pins tell nothing.
                        self.show_leds(
                            self._image_leds(target, MAKECODE_DISPLAY) if self.makecode else self._sample_leds(target)
                        )
                    elif self.runtime == "micropython":
                        self.show_leds(self._image_leds(target, MICROPYTHON_DISPLAY))
                    else:
                        # A board plugged in with a program on it: a MakeCode one shows here, any other shows nothing.
                        self.show_leds(self._image_leds(target, MAKECODE_DISPLAY))
                failed = 0
            except Exception as error:  # noqa: BLE001 - a pulled cable shows here first; the watcher reports it
                print("poll:", type(error).__name__, error, file=sys.stderr)
                failed += 1
                if failed >= 3:
                    with self.swd:
                        self.close_swd()
                time.sleep(1)

    def examine(self, target):
        """Whether a board just plugged in runs our MicroPython: then its prompt and display work before any run."""
        self.examined = True
        path = os.path.join(DATA, f"micropython-{MICROPYTHON}.hex")
        if os.path.exists(path):
            pages, _settings = image_of(path)
            address = sorted(pages)[len(pages) // 2]
            if all(
                bytes(target.read_memory_block8(a, 256)) == bytes(pages[a][:256]) for a in (min(pages), address)
            ):
                self.runtime = "micropython"

    def show_leds(self, leds):
        if leds == self.leds:
            return
        self.leds = leds
        if self.frames is not None and leds:
            self.frames.append((time.time(), leds))
        send({"event": "leds", "leds": leds})

    def _image_leds(self, target, address):
        """The display from the image a runtime keeps of it, by the pointer at `address`; "" when there is none."""
        image = target.read32(address)
        if not RAM <= image < RAM_END - 31:
            return ""
        data = bytes(target.read_memory_block8(image, 31))  # references, width, height (16 bits each), the LEDs
        if struct.unpack_from("<HH", data, 2) != (5, 5):
            return ""
        return "".join(str(min(9, round(math.log2(b)) + 1) if b else 0) for b in data[6:])

    def _sample_leds(self, target):
        """The display as the pins drive it: each LED's share of the time its row is on, over some refreshes."""
        reads = [
            (target.read32(GPIO[0] + 0x504, now=False), target.read32(GPIO[1] + 0x504, now=False)) for _ in range(40)
        ]
        samples = [(zero(), one()) for zero, one in reads]
        on, lit = [0] * 25, [0] * 25
        for (zero, one), (after, _one) in zip(samples, samples[1:], strict=False):
            for row, (_port, pin) in enumerate(LED_ROWS):
                if not zero >> pin & 1:
                    continue
                for column, (port, pin_) in enumerate(LED_COLUMNS):
                    # The ports are read one after the other: port 1 counts only while the row stayed on around it.
                    if port and not after >> pin & 1:
                        continue
                    on[row * 5 + column] += 1
                    lit[row * 5 + column] += not (one if port else zero) >> pin_ & 1
        leds = []
        for index, count in enumerate(lit):
            share = count / on[index] if on[index] else 0
            level = max(1, round(share * 9)) if count >= 2 and share > 0.08 else 0
            before = int(self.leds[index]) if self.leds else 0
            # Sampling is uneven: a level one off the last is the same one.
            leds.append(before if before and level and abs(level - before) <= 1 else level)
        for row in range(5):
            # A row's turn can fall between two samples: it is off only when the next look misses it too.
            seen = any(on[row * 5 : row * 5 + 5])
            if not seen and not self.missed[row] and self.leds:
                leds[row * 5 : row * 5 + 5] = [int(c) for c in self.leds[row * 5 : row * 5 + 5]]
            self.missed[row] = not seen
        return "".join(map(str, leds))

    def _read_rtt(self, target):
        if bytes(target.read_memory_block8(self.rtt, 10)) != b"SEGGER RTT":
            return b""
        _name, start, size, write, read, _flags = target.read_memory_block32(self.rtt + 24, 6)
        if not (RAM <= start < RAM_END and 0 < size <= 0x10000 and write < size and read < size) or write == read:
            return b""
        if write > read:
            data = target.read_memory_block8(start + read, write - read)
        else:
            data = target.read_memory_block8(start + read, size - read)
            data += target.read_memory_block8(start, write) if write else []
        target.write32(self.rtt + 24 + 16, write)
        return bytes(data)

    def crash_report(self):
        """What a stopped or halted native program was doing: registers, the fault's cause, likely callers."""
        with self.swd:
            target = self.target()
            was_running = not target.is_halted()
            if was_running:
                target.halt()
            try:
                names = [f"r{n}" for n in range(13)] + ["sp", "lr", "pc", "xpsr"]
                values = dict(zip(names, target.read_core_registers_raw(names), strict=True))
                reasons = []
                sp = values["sp"]
                if values["xpsr"] & 0x1FF == 3:
                    # At the fault's entry the processor has just stacked the registers of what it interrupted.
                    frame = target.read_memory_block32(sp, 8)
                    for name, value in zip(["r0", "r1", "r2", "r3", "r12", "lr", "pc", "xpsr"], frame, strict=True):
                        values[name] = value
                    sp += 32
                    cause = target.read32(0xE000ED28)
                    for bit, said in FAULTS.items():
                        if cause >> bit & 1:
                            reasons.append(said)
                    if cause >> 15 & 1:
                        reasons.append(f"address 0x{target.read32(0xE000ED38):08x}")
                    values["sp"] = sp
                frames = []
                if self.elf:
                    addresses = [values["pc"] & ~1]
                    if self.elf.after_call(values["lr"] & ~1):
                        addresses.append(values["lr"] & ~1)
                    if RAM <= sp < RAM_END:
                        for word in target.read_memory_block32(sp & ~3, min(512, (RAM_END - (sp & ~3)) // 4)):
                            if word & 1 and self.elf.function(word & ~1) and self.elf.after_call(word & ~1):
                                addresses.append(word & ~1)
                    for index, address in enumerate(addresses):
                        one = self.elf.frame(address - (2 if index else 0), self.folder)
                        if not frames or one != frames[-1]:
                            frames.append(one)
                return {
                    "reasons": reasons,
                    "frames": frames[:24],
                    "registers": {k: f"0x{v:08x}" for k, v in values.items()},
                }
            finally:
                if was_running:
                    target.resume()

    def crashed(self):
        """The crash in this run's output so far, once it is whole; None while there is none."""
        text = self.text.replace("\r\n", "\n")
        if self.runtime == "micropython":
            found = re.search(r"Traceback \(most recent call last\):\n((?:  .*\n)+)(\S.*)\n", text)
            if not found:
                return None
            if found.group(2).startswith("KeyboardInterrupt"):
                return None
            places = re.findall(r'  File "([^"]+)", line (\d+)(?:, in (\S+))?', found.group(1))
            frames = []
            for name, line, function in reversed(places):
                path = os.path.join(self.folder, name)
                mine = os.path.exists(path)
                frames.append(
                    {"address": "", "function": function, "file": path if mine else name, "line": int(line), "mine": mine}
                )
            return self._crash(found.group(2), frames, [], {})
        panic = re.search(r"panicked at ([^\n]+?):(\d+):(\d+):?\n([^\n]*)\n?", text)
        if panic:
            time.sleep(0.1)
            report = self.crash_report()
            file = os.path.normpath(os.path.join(self.folder, panic.group(1)))
            crash = self._crash(f"panic: {panic.group(4)}", report["frames"], [], report["registers"])
            crash["file"], crash["line"] = file, int(panic.group(2))
            return crash
        if self.fault_seen:
            report = self.crash_report()
            message = "HardFault" + (": " + ", ".join(report["reasons"]) if report["reasons"] else "")
            return self._crash(message, report["frames"], report["reasons"], report["registers"])
        return None

    @staticmethod
    def _crash(message, frames, reasons, registers):
        own = next((f for f in frames if f["mine"]), frames[0] if frames else {"file": "", "line": 0})
        return {"message": message, "file": own["file"], "line": own["line"], "frames": frames, "registers": registers}

    def follow(self, until, seconds, started):
        """Waits for `until` in the output, a crash, the program's end, or the time."""
        deadline = time.time() + seconds
        while True:
            crash = self.crashed()
            if crash:
                time.sleep(0.1)
                return {"outcome": "crashed", "crash": crash}
            text = self.text.replace("\r\n", "\n")
            if until and until in text:
                return {"outcome": "matched"}
            if self.runtime == "micropython" and re.search(r"(^|\n)>>> $", text) and time.time() - started > 0.3:
                return {"outcome": "finished"}
            if self.cancelled.is_set():
                raise Cancelled()
            if time.time() >= deadline:
                return {"outcome": "running"}
            time.sleep(0.03)

    # -- commands

    def do_run(self, folder, until="", seconds=5.0, makecode="", **_):
        folder = os.path.realpath(os.path.expanduser(folder))
        if not os.path.isdir(folder):
            raise Fail(f"no folder {folder}")
        config, path = {}, os.path.join(folder, "microbit.toml")
        if os.path.exists(path):
            with open(path, "rb") as handle:
                try:
                    config = tomllib.load(handle)
                except tomllib.TOMLDecodeError as error:
                    raise Fail(f"microbit.toml: {error}") from error
        kind = config.get("type")
        if kind is None:
            native = "build" in config or os.path.exists(os.path.join(folder, "Cargo.toml"))
            blocks = not native and os.path.exists(os.path.join(folder, "pxt.json"))
            kind = "native" if native else "makecode" if blocks else "micropython"
        began = time.time()
        try:
            if kind == "micropython":
                pushed = self.push_python(folder, config.get("files", []))
            elif kind == "makecode":
                pushed = self.push_makecode(folder, makecode)
            else:
                pushed = self.push_native(folder, config)
        except BuildFailed as failed:
            crash = {**failed.at, "frames": [], "registers": {}}
            self.phase("build-failed", folder, crash)
            self.emit(failed.said + "\n", "build")
            return {"outcome": "build-failed", "crash": crash, "output": failed.said, "pushed": [], "prepared": 0}
        prepared = time.time() - began
        self.phase("running", folder)
        started = time.time()
        result = self.follow(until, seconds, started)
        if result["outcome"] == "finished" or result["outcome"] == "crashed":
            self.phase(result["outcome"], folder, result.get("crash"))
        output = self.text.replace("\r\n", "\n")
        return {**result, "output": output[-20_000:], "pushed": pushed, "prepared": round(prepared, 2)}

    def do_wait(self, until="", seconds=5.0, **_):
        before = len(self.text)
        result = self.follow(until, seconds, 0) if not until else self._wait_new(until, seconds, before)
        return {**result, "output": self.text[before:].replace("\r\n", "\n")[-20_000:]}

    def _wait_new(self, until, seconds, before):
        deadline = time.time() + seconds
        while time.time() < deadline:
            if self.cancelled.is_set():
                raise Cancelled()
            if until in self.text[before:].replace("\r\n", "\n"):
                return {"outcome": "matched"}
            time.sleep(0.03)
        return {"outcome": "running"}

    def do_look(self, seconds=0.0, **_):
        """The display's pictures over `seconds`, each with its time in it."""
        started = time.time()
        self.frames = [(started, self.leds)] if self.leds else []
        try:
            while time.time() < started + seconds and len(self.frames) < 200:
                if self.cancelled.is_set():
                    raise Cancelled()
                time.sleep(0.03)
            return {"frames": [{"at": round(at - started, 2), "leds": leds} for at, leds in self.frames]}
        finally:
            self.frames = None

    def do_reset(self, **_):
        self.text = ""
        if self.runtime == "native":
            self.start_native()
        else:
            with self.swd:
                self.target().reset()
        self.phase("running", self.folder)
        return {}

    def do_stop(self, **_):
        if self.runtime == "native":
            with self.swd:
                self.target().halt()
        else:
            self.enter_repl()
            self.leave_repl()
        self.phase("stopped", self.folder)
        return {}

    def do_eval(self, code, seconds=10.0, **_):
        if self.runtime == "native":
            raise Fail("the board runs a native program: eval needs MicroPython")
        try:
            self.enter_repl()
            try:  # an expression answers its value, as at a prompt
                compile(code, "eval", "eval")
                code = f"_v=({code})\nif _v is not None: print(repr(_v))"
            except SyntaxError:
                pass
            out, error = self.execute(code, seconds)
        finally:
            self.leave_repl()
        self.phase("stopped", self.folder)
        return {"output": out.replace("\r\n", "\n"), "error": error.replace("\r\n", "\n")}

    def do_press(self, button, ms=150, until="", seconds=5.0, **_):
        mark = len(self.text)
        pins = [BUTTONS[one] for one in button]
        # MicroPython debounces: a press right after another is none unless it saw the button up for a while.
        time.sleep(max(0.0, self.released + 0.15 - time.time()))
        with self.swd:
            target = self.target()
            before = []
            for port, pin in pins:
                config = GPIO[port] + 0x700 + pin * 4
                before.append((config, target.read32(config)))
            for port, pin in pins:
                target.write32(GPIO[port] + 0x50C, 1 << pin)
            for config, was in before:
                target.write32(config, (was | 1) & ~2)  # output, input buffer still connected
            target.read32(before[0][0])  # pyocd sends writes with the next read: now, not when the press ends
        try:
            time.sleep(ms / 1000)
        finally:
            with self.swd:
                for config, was in before:
                    target.write32(config, was)
                target.read32(before[0][0])
            self.released = time.time()
        result = self._wait_new(until, seconds, mark) if until else {"outcome": "running"}
        return {**result, "output": self.text[mark:].replace("\r\n", "\n")[-20_000:]}

    def do_inspect(self, **_):
        if self.runtime != "native":
            raise Fail("inspect needs a native program; use eval with MicroPython")
        return self.crash_report()

    def handle(self, request):
        command = getattr(self, "do_" + request["cmd"], None)
        if command is None:
            return {"ok": False, "error": f"unknown command {request['cmd']}"}
        self.cancelled.clear()
        self.busy = True
        try:
            answer = command(**{k: v for k, v in request.items() if k not in ("id", "cmd")})
            return {"ok": True, "leds": self.leds, **answer}
        except Cancelled:
            return {"ok": True, "outcome": "cancelled", "output": self.text.replace("\r\n", "\n")[-20_000:]}
        except Fail as error:
            self.phase("idle")
            return {"ok": False, "error": str(error)}
        except Exception as error:  # noqa: BLE001 - every request gets an answer
            traceback.print_exc()
            with self.swd:
                self.close_swd()
            self.phase("idle")
            return {"ok": False, "error": f"{type(error).__name__}: {error}"}
        finally:
            self.busy = False
            with self.arrived:
                self.quiet = False


class BuildFailed(Exception):
    def __init__(self, said, at):
        super().__init__(said)
        self.said, self.at = said, at


FAULTS = {
    0: "instruction access violation",
    1: "data access violation",
    8: "instruction bus error",
    9: "precise data bus error",
    10: "imprecise data bus error",
    16: "undefined instruction",
    17: "invalid state",
    18: "invalid return",
    19: "no coprocessor",
    24: "unaligned access",
    25: "divide by zero",
}


def main():
    board = Board()
    jobs = queue.Queue()

    def work():
        while True:
            request = jobs.get()
            send({"id": request["id"], **board.handle(request)})

    for job in (board.watch, board.poll, board.monitor, work):
        threading.Thread(target=job, daemon=True).start()
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except ValueError:
            continue
        if request["cmd"] == "cancel":
            board.cancelled.set()
            send({"id": request["id"], "ok": True})
        elif request["cmd"] == "input":
            try:
                board.serial_port().write(request["text"].encode())
                send({"id": request["id"], "ok": True})
            except (Fail, OSError, serial.SerialException) as error:
                send({"id": request["id"], "ok": False, "error": str(error)})
        else:
            jobs.put(request)
    board.close_swd()


if __name__ == "__main__":
    main()
