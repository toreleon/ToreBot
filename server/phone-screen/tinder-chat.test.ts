import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { parseUiNodes } from "../drivers/phone-proxy.ts";
import { manageTinderChat } from "./tinder-chat.ts";
import { openPhoneSendJournal } from "./phone-send-journal.ts";
import { removeTempDir } from "../testing/cleanup.ts";

const node = (id: string, content = "", bounds = "[0,0][1080,2400]", attributes = "") =>
  `<node package="com.tinder" resource-id="com.tinder:id/${id}" bounds="${bounds}" ${attributes}>${content}</node>`;
const text = (id: string, value: string, bounds: string) => node(id, "", bounds, `text="${value}"`);
const row = (name: string, preview: string, bounds: string) => node("matchRowView",
  text("matchName", name, bounds) + text("message", preview, bounds), bounds, 'clickable="true"');
const inbox = (rows: string) => node("match_list_view", node("matchListRecycler", rows));
const alex = row("Alex", "See you tomorrow", "[0,600][1080,780]");
const match = node("newMatchAvatarAndNameContainer", text("matchName", "Jamie", "[200,450][400,510]"),
  "[200,250][400,510]", 'clickable="true"');
const discovery = node("main_tab_layout", node("action_matches", "", "[648,2190][864,2337]", 'clickable="true"'));

function conversation({ name = "Alex", draft = "", focused = false, sent = "", pending = false, sendEnabled = true } = {}) {
  const message = (value: string, bounds: string) => node("chatMessageBody", text("chatTextMessageContent", value, bounds), bounds);
  const newMessage = sent ? node("chatRow", message(sent, "[650,1460][1059,1590]") +
    (pending ? node("chatMessagePending", "", "[880,1590][1059,1640]") : ""), "[0,1460][1080,1640]") : "";
  const timeline = node("chat_recycler_view", text("layout_chat_message_timestamp", "Today 9:00 AM", "[400,1000][660,1060]") +
    message("How was the trip?", "[38,1100][540,1240]") + message("It was great", "[650,1300][1059,1430]") + newMessage);
  const composer = node("textMessageInput", "", "[147,2218][1059,2316]",
    `class="android.widget.EditText" text="${draft || "Message…"}" clickable="true" focused="${focused}"`);
  const hint = draft ? "" : text("textMessageInputHintOverlay", "Message…", "[147,2218][1059,2316]");
  const send = draft ? node("textMessageSendButton", "", "[902,2218][1059,2316]",
    `class="android.widget.Button" clickable="true" enabled="${sendEnabled}"`) : "";
  return node("chatRootContainer", node("chatToolbar", text("textViewName", name, "[306,185][503,259]") +
    node("navigationView", "", "[0,143][158,301]", 'clickable="true"')) + timeline + node("chatFooterContainer", composer + hint + send));
}

function phone(screens: string[]) {
  let position = 0;
  const read = vi.fn(async () => parseUiNodes(screens[Math.min(position++, screens.length - 1)] ?? "", true));
  const tap = vi.fn(async (_point: [number, number]) => {});
  const typeDraft: Parameters<typeof manageTinderChat>[1]["typeDraft"] = vi.fn(async (_text, ready, confirm) => {
    await ready();
    return confirm();
  });
  return { read, tap, typeDraft };
}

describe("Tinder chat", () => {
  it("reconciles a pending send after the proxy restarts without pressing Send again", async () => {
    const directory = mkdtempSync(join(tmpdir(), "omb-phone-send-"));
    const draft = "See you tomorrow";
    const command = { action: "send", name: "Alex", text: draft };
    const first = openPhoneSendJournal(directory, "device/bot", "turn-1");
    try {
      const interrupted = phone([conversation({ draft })]);
      interrupted.tap.mockRejectedValueOnce(new Error("Disconnected after Send"));
      await expect(manageTinderChat(command, { ...interrupted, sends: first })).rejects.toThrow("did not confirm");
      expect(first.receipt("alex", draft)).toMatchObject({ state: "pending", before: 0 });
    } finally {
      first.close();
    }
    const restarted = openPhoneSendJournal(directory, "device/bot", "turn-2");
    try {
      const uncertain = phone([conversation({ draft })]);
      await expect(manageTinderChat(command, { ...uncertain, sends: restarted })).rejects.toThrow("did not confirm");
      expect(uncertain.tap).not.toHaveBeenCalled();
      const reconciled = phone([conversation({ sent: draft })]);
      await expect(manageTinderChat(command, { ...reconciled, sends: restarted })).resolves.toMatchObject({ sent: true });
      expect(reconciled.tap).not.toHaveBeenCalled();
      await expect(manageTinderChat(command, { ...reconciled, sends: restarted })).resolves.toMatchObject({ sent: true });
    } finally {
      restarted.close();
      await removeTempDir(directory);
    }
  });
  it("opens Messages and lists existing threads and new matches", async () => {
    const device = phone([discovery, inbox(match + alex)]);
    await expect(manageTinderChat({ action: "list" }, device)).resolves.toEqual({ conversations: [
      { name: "Jamie", kind: "match", preview: null },
      { name: "Alex", kind: "conversation", preview: "See you tomorrow" },
    ] });
    expect(device.tap.mock.calls).toEqual([[[756, 2263]]]);
  });

  it("opens an exact visible match and returns its messages in order", async () => {
    const device = phone([inbox(alex), inbox(alex), conversation()]);
    await expect(manageTinderChat({ action: "read", name: " alex " }, device)).resolves.toEqual({ conversation: {
      name: "Alex", draft: "", messages: [
        { text: "How was the trip?", direction: "incoming", timestamp: "Today 9:00 AM" },
        { text: "It was great", direction: "outgoing", timestamp: "Today 9:00 AM" },
      ],
    } });
    expect(device.tap.mock.calls).toEqual([[[540, 690]]]);
  });

  it("checks focus and keeps a Unicode reply in the composer", async () => {
    const draft = "Chào Alex 😊";
    const device = phone([conversation(), conversation({ focused: true }), conversation({ focused: true, draft })]);
    await expect(manageTinderChat({ action: "draft", name: "Alex", text: draft }, device)).resolves.toMatchObject({
      drafted: true, conversation: { name: "Alex", draft },
    });
    expect(device.tap.mock.calls).toEqual([[[603, 2267]]]);
    expect(device.typeDraft).toHaveBeenCalledExactlyOnceWith(draft, expect.any(Function), expect.any(Function));
  });

  it("preserves an existing draft and treats a repeated draft request as complete", async () => {
    const device = phone([conversation({ draft: "I was typing" })]);
    await expect(manageTinderChat({ action: "draft", name: "Alex", text: "Something else" }, device)).rejects.toThrow("different draft");
    await expect(manageTinderChat({ action: "draft", name: "Alex", text: "I was typing" }, device)).resolves.toMatchObject({ drafted: true });
    expect(device.tap).not.toHaveBeenCalled();
    expect(device.typeDraft).not.toHaveBeenCalled();
  });

  it("leaves ambiguous name matches alone", async () => {
    const device = phone([inbox(alex + row("Alex", "Another chat", "[0,780][1080,960]"))]);
    await expect(manageTinderChat({ action: "read", name: "Alex" }, device)).rejects.toThrow("More than one visible Tinder conversation");
    expect(device.tap).not.toHaveBeenCalled();
  });

  it("stops before typing when the recipient changes after focus", async () => {
    const device = phone([conversation(), conversation({ name: "Jamie", focused: true })]);
    await expect(manageTinderChat({ action: "draft", name: "Alex", text: "Hi" }, device)).rejects.toThrow("conversation changed");
    expect(device.read).toHaveBeenCalledTimes(2);
    expect(device.tap).toHaveBeenCalledTimes(1);
  });

  it("sends the exact prepared reply once and waits for an outgoing message to settle", async () => {
    const draft = "Chào Alex 😊";
    const device = phone([conversation({ draft }), conversation({ sent: draft, pending: true }), conversation({ sent: draft })]);
    const request = { action: "send", name: "Alex", text: draft };
    await expect(manageTinderChat(request, device)).resolves.toMatchObject({ sent: true,
      conversation: { name: "Alex", draft: "", messages: expect.arrayContaining([
        { text: draft, timestamp: "Today 9:00 AM", direction: "outgoing" },
      ]) },
    });
    expect(device.read).toHaveBeenCalledTimes(3);
    await expect(manageTinderChat(request, device)).rejects.toThrow("Prepare the exact message");
    expect(device.tap.mock.calls).toEqual([[[980, 2267]]]);
    expect(device.typeDraft).not.toHaveBeenCalled();
  });

  it("leaves a different draft or a disabled Send button alone", async () => {
    const request = { action: "send", name: "Alex", text: "New reply" };
    const existing = phone([conversation({ draft: "I was typing" })]);
    await expect(manageTinderChat(request, existing)).rejects.toThrow("Prepare the exact message");
    expect(existing.tap).not.toHaveBeenCalled();
    const disabled = phone([conversation({ draft: "New reply", sendEnabled: false })]);
    await expect(manageTinderChat(request, disabled)).rejects.toThrow("no enabled Send button");
    expect(disabled.tap).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed send when only the earlier copy of the message is visible", async () => {
    const draft = "It was great";
    const device = phone([conversation({ draft }), conversation()]);
    await expect(manageTinderChat({ action: "send", name: "Alex", text: draft }, device)).rejects.toThrow("did not confirm the send");
    expect(device.tap).toHaveBeenCalledTimes(1);
  });
});
