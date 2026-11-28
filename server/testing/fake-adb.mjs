#!/usr/bin/env node
// A scripted adb with a phone that runs scrcpy-server. Its state lives beside the script, so a test runs its own
// copy in a throwaway folder:
//   calls.ndjson   every invocation's arguments, one JSON array per line
//   mode           "" | "gone" | "no-port" | "vanishes" | "exits" | "silent" | "hangs-up" | "no-control" |
//                  "drops-control" | "resets-control" | "outlives-adb" |
//                  "stderr:<what the server writes to its stderr>", read on every invocation
//   video.bin      what the scrcpy server sends on its video socket: the first byte at once, the rest in further
//                  writes when `forward --remove` runs, which returns once all of it is written, so that an opened
//                  session always has several chunks waiting
//   control.hex    every byte the scrcpy server has received on its control socket, in hex
//   control.closed written once the scrcpy server has seen its control connection close
//   devices        what `devices -l` lists under its heading, one line per device
//   port           the local port the last `forward tcp:0` chose
//   remove-<port>  where `forward --remove tcp:<port>` reaches the server running behind that port. A test that
//                  connects there afterwards sends more video: what it writes goes out on the video socket
//   server.pid     the running `shell … app_process …`, once it listens
import { appendFileSync, existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const state = (name) => join(here, name);
const invocation = process.argv.slice(2);
appendFileSync(state("calls.ndjson"), `${JSON.stringify(invocation)}\n`);
const args = invocation[0] === "-H" ? invocation.slice(4) : invocation;

const mode = existsSync(state("mode")) ? readFileSync(state("mode"), "utf8").trim() : "";
const [, serial, command, ...rest] = args;
const startsServer = command === "shell" && rest.includes("app_process");
const displays = () => readdirSync(here).flatMap((file) => /^display-(\d+)$/.test(file)
  ? [[file.slice(8), readFileSync(state(file), "utf8")]] : []);
const scrcpySocket = "localabstract:scrcpy_";

if (command === "shell" && rest[0] === "getprop ro.boot.qemu.avd_name && getprop sys.boot_completed" && existsSync(state("avd-properties"))) {
  process.stdout.write(readFileSync(state("avd-properties"), "utf8"));
} else if (command === "shell" && rest.join(" ") === "dumpsys activity activities" && existsSync(state("active-app"))) {
  const name = readFileSync(state("active-app"), "utf8").trim();
  process.stdout.write(`  topResumedActivity=ActivityRecord{123 u0 ${name}/.Main t1}\n`);
} else if (command === "shell" && rest.slice(0, 3).join(" ") === "dumpsys activity exit-info" && existsSync(state("exit-info"))) {
  process.stdout.write(readFileSync(state("exit-info"), "utf8"));
} else if (command === "shell" && rest.join(" ") === "dumpsys window displays" && existsSync(state("active-app"))) {
  for (const [id, name] of [["0", readFileSync(state("active-app"), "utf8").trim()], ...displays()]) {
    const focus = name ? `Window{123 u0 ${name}/${name}.Main}` : "null";
    const app = name ? `ActivityRecord{123 u0 ${name}/.Main t1}` : "null";
    process.stdout.write(`  Display: mDisplayId=${id} (organized)\n    mCurrentFocus=${focus}\n    mFocusedApp=${app}\n`);
  }
} else if (command === "shell" && rest.join(" ") === "dumpsys display") {
  for (const [id] of displays()) process.stdout.write(`  Display ${id}:\n    mPrimaryDisplayDevice=scrcpy(virtual:com.android.shell,2000,scrcpy,${id})\n`);
} else if (command === "shell" && rest.join(" ") === "dumpsys SurfaceFlinger --display-id") {
  for (const [id] of displays()) process.stdout.write(`Display 900000${id} (Virtual display): displayName="scrcpy" uniqueId="virtual:com.android.shell,2000,scrcpy,${id}"\n`);
} else if (command === "exec-out" && rest[0] === "screencap" && rest.includes("-d")) {
  const id = rest.at(-1).slice(6);
  if (!existsSync(state(`display-${id}`))) process.exit(1);
  process.stdout.write(Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(id)]));
} else if (command === "shell" && rest.slice(0, 2).join(" ") === "input -d" && rest.at(-1) === "KEYCODE_PASTE") {
  writeFileSync(state(`pasted-${rest[2]}`), readFileSync(state("clipboard"), "utf8"));
} else if (command === "shell" && rest[0] === "pm" && rest[1] === "path" && existsSync(state("apps"))) {
  const name = rest.at(-1);
  if (readFileSync(state("apps"), "utf8").split(/\s+/).includes(name)) process.stdout.write(`package:/data/app/${name}/base.apk\n`);
} else if (command === "shell" && rest.slice(0, 3).join(" ") === "cmd package resolve-activity" && existsSync(state("apps"))) {
  const name = rest.at(-1);
  if (readFileSync(state("apps"), "utf8").split(/\s+/).includes(name)) process.stdout.write(`${name}/.Main\n`);
} else if (command === "shell" && rest.slice(0, 2).join(" ") === "am start" && existsSync(state("apps"))) {
  const component = rest.indexOf("-n");
  const name = component >= 0 ? rest[component + 1].split("/")[0] : rest[rest.indexOf("-p") + 1];
  const display = rest.indexOf("--display");
  writeFileSync(state(display >= 0 && rest[display + 1] !== "0" ? `display-${rest[display + 1]}` : "active-app"), name);
  process.stdout.write("Status: ok\n");
} else if (command === "shell" && rest[0] === "cmd" && rest[1] === "notification" && existsSync(state("notifications.json"))) {
  const records = JSON.parse(readFileSync(state("notifications.json"), "utf8"));
  if (rest[2] === "list") process.stdout.write(Object.keys(records).join("\n"));
  if (rest[2] === "get") process.stdout.write(records[rest[3].slice(1, -1)] ?? "");
} else if (args[0] === "devices") {
  const listed = mode !== "gone" && existsSync(state("devices")) ? readFileSync(state("devices"), "utf8") : "";
  process.stdout.write(`List of devices attached\n${listed}\n`);
} else if (mode === "gone" && !startsServer) {
  process.stderr.write(`adb: device '${serial}' not found\n`);
  process.exit(1);
}

if (command === "forward" && rest[0] === "tcp:0" && mode !== "no-port") {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => {
      writeFileSync(state("port"), String(port));
      if (rest[1]?.startsWith(scrcpySocket)) writeFileSync(state(`port-${rest[1].slice(scrcpySocket.length)}`), String(port));
      if (mode === "vanishes") unlinkSync(fileURLToPath(import.meta.url));
      process.stdout.write(`${port}\n`);
    });
  });
}

if (command === "forward" && rest[0] === "--remove") {
  const server = state(`remove-${rest[1].slice("tcp:".length)}`);
  if (existsSync(server)) {
    connect({ host: "127.0.0.1", port: Number(readFileSync(server, "utf8")) })
      .on("error", () => {})
      .resume();
  }
}

if (startsServer) {
  if (mode === "exits") process.exit(1);
  if (mode.startsWith("stderr:")) process.stderr.write(`${mode.slice("stderr:".length)}\n`);
  // The phone's scrcpy outlives the adb child that started it and reads its control socket meanwhile: those bytes
  // reach it through the adb server.
  if (mode === "outlives-adb") process.on("SIGTERM", () => {});
  const portFile = state(`port-${rest.find((arg) => arg.startsWith("scid="))?.slice(5)}`);
  const port = Number(readFileSync(existsSync(portFile) ? portFile : state("port"), "utf8"));
  const virtual = rest.some((arg) => arg.startsWith("new_display="));
  if (virtual) process.stdout.write(`[server] INFO: New display: 720x1280/320 (id=${port})\n`);
  const video = readFileSync(state("video.bin"));
  const pieceLength = Math.ceil(video.length / 4);
  const writeInTurns = (socket, bytes, written) => {
    if (bytes.length === 0) written();
    else socket.write(bytes.subarray(0, pieceLength), () => setImmediate(writeInTurns, socket, bytes.subarray(pieceLength), written));
  };
  let connections = 0;
  let viewer;
  let control;
  const phone = createServer((socket) => {
    connections += 1;
    socket.on("error", () => {});
    if (mode === "silent") return;
    // Like adb before the phone listens: the first connection is accepted, then closed without a byte.
    if (connections === 1) socket.destroy();
    else if (connections === 2) {
      if (mode === "no-control") phone.close();
      // scrcpy 5.0.1 sends one byte on its video connection, then takes its control connection before it sends more.
      (viewer = socket).write(video.subarray(0, 1));
    } else {
      phone.close();
      control = socket;
      if (mode === "drops-control") socket.end("unread");
      // scrcpy 5.0.1 stops when its control connection closes.
      else {
        socket.on("data", (bytes) => {
          appendFileSync(state("control.hex"), bytes.toString("hex"));
          if (!virtual) return;
          if (bytes.length >= 14 && bytes[0] === 9 && bytes[9] === 0) {
            writeFileSync(state("clipboard"), bytes.subarray(14));
            socket.write(Buffer.concat([Buffer.from([1]), bytes.subarray(1, 9)]));
          } else if (bytes[0] === 8) {
            const text = readFileSync(state("clipboard"));
            const header = Buffer.alloc(5);
            header.writeUInt32BE(text.length, 1);
            socket.write(Buffer.concat([header, text]));
          }
        }).on("close", () => {
          writeFileSync(state("control.closed"), "");
          if (virtual && existsSync(state(`display-${port}`))) unlinkSync(state(`display-${port}`));
          process.exit();
        });
      }
    }
  }).listen(port, "127.0.0.1", () => {
    writeFileSync(state("server.pid"), String(process.pid));
  });
  let removed = false;
  const forwardRemoved = createServer((socket) => {
    socket.on("error", () => {});
    if (removed) return void socket.pipe(viewer, { end: false });
    removed = true;
    // Like adb, which takes no connection to a forward it has removed.
    phone.close();
    writeInTurns(viewer, video.subarray(1), () => {
      if (mode === "hangs-up") viewer.end();
      if (mode === "resets-control") control.resetAndDestroy();
      socket.end();
    });
  }).listen(0, "127.0.0.1", () => {
    writeFileSync(state(`remove-${port}`), String(forwardRemoved.address().port));
  });
}
