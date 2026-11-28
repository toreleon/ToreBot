import type { UiNode } from "../drivers/phone-proxy.ts";
import type { PhoneSendJournal } from "./phone-send-journal.ts";

export const TINDER_CHAT_ACTIONS = ["list", "read", "draft", "send"] as const;
export const TINDER_DRAFT_LIMIT = 256;

const TINDER = "com.tinder";
const ID_PREFIX = `${TINDER}:id/`;
const MAX_SCREEN_READS = 4;
const MESSAGE_TEXT_IDS = ["chatTextMessageContent", "chatTextMessageContentSender", "chatTextMessageContentEmojiSender",
  "chatTextMessageEmojiContent", "chatTextMessageEmojiOnlyContent"];

type TinderMessage = { text: string; direction: "incoming" | "outgoing" | null; timestamp: string | null; status?: "pending" | "failed" };
type TinderConversation = { name: string; messages: TinderMessage[]; draft: string };
type InboxRow = { node: UiNode; name: string; preview: string | null; kind: "conversation" | "match" };
type Thread = { conversation: TinderConversation; composer?: UiNode; back?: UiNode; send?: UiNode };
type Screen = { inbox?: InboxRow[]; thread?: Thread; matchesTab?: UiNode; closeProfile?: UiNode };

type ChatPhone = {
  sends?: PhoneSendJournal;
  read(): Promise<readonly UiNode[]>;
  tap(point: [number, number]): Promise<unknown>;
  typeDraft(text: string, ready: () => Promise<unknown>, confirm: () => Promise<TinderConversation>): Promise<TinderConversation>;
};

function inside(node: UiNode, frame: UiNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent === frame) return true;
  }
  return false;
}

function visible(node: UiNode): boolean {
  const [left, top, right, bottom] = node.bounds;
  return node.packageName === TINDER && !node.password && left < right && top < bottom;
}

const role = (node: UiNode, id: string) => node.id === ID_PREFIX + id;
const label = (node: UiNode | undefined) => (node?.text || node?.description || "").trim();
const nameKey = (name: string) => name.normalize("NFC").trim().toLowerCase();

function unique(nodes: readonly UiNode[], id: string, frame?: UiNode): UiNode | undefined {
  const [node, other] = nodes.filter((candidate) => role(candidate, id) && (!frame || inside(candidate, frame)));
  return other ? undefined : node;
}

function tapPoint(node: UiNode): [number, number] {
  const [left, top, right, bottom] = node.bounds;
  return [Math.floor((left + right) / 2), Math.floor((top + bottom) / 2)];
}

function messageDirection(body: UiNode, list: UiNode): TinderMessage["direction"] {
  const [left, , right] = list.bounds;
  const start = body.bounds[0] - left;
  const end = right - body.bounds[2];
  if (Math.abs(start - end) < (right - left) * 0.03) return null;
  return start > end ? "outgoing" : "incoming";
}

function chatMessages(nodes: readonly UiNode[], list: UiNode): TinderMessage[] {
  const timeline = nodes.filter((node) => inside(node, list) &&
    (role(node, "layout_chat_message_timestamp") || role(node, "chatMessageBody")))
    .sort((a, b) => a.bounds[1] - b.bounds[1]);
  const messages: TinderMessage[] = [];
  let timestamp: string | null = null;
  for (const node of timeline) {
    if (role(node, "layout_chat_message_timestamp")) {
      timestamp = label(node) || null;
      continue;
    }
    const text = MESSAGE_TEXT_IDS.map((id) => label(unique(nodes, id, node))).find(Boolean);
    if (!text) continue;
    let row = node;
    while (row.parent && row.parent !== list) row = row.parent;
    const failed = nodes.some((candidate) => inside(candidate, row) && role(candidate, "chatMessageFailedStatus"));
    const pending = nodes.some((candidate) => inside(candidate, row) && role(candidate, "chatMessagePending"));
    messages.push({ text, direction: messageDirection(node, list), timestamp,
      ...(failed ? { status: "failed" } : pending ? { status: "pending" } : {}) });
  }
  return messages;
}

function screen(nodes: readonly UiNode[]): Screen {
  const inTinder = nodes.filter(visible);
  const profile = unique(inTinder, "user_rec_sparks_profile");
  if (profile) {
    const close = unique(inTinder, "profile_action_button", profile);
    return { closeProfile: close?.clickable && /^close profile$/iu.test(label(close)) ? close : undefined };
  }

  const root = unique(inTinder, "chatRootContainer");
  if (root) {
    const toolbar = unique(inTinder, "chatToolbar", root);
    const name = toolbar && label(unique(inTinder, "textViewName", toolbar));
    if (!name) return {};
    const list = unique(inTinder, "chat_recycler_view", root);
    const field = unique(inTinder, "textMessageInput", root);
    const composer = field?.className === "android.widget.EditText" && !field.disabled ? field : undefined;
    const hint = label(unique(inTinder, "textMessageInputHintOverlay", root));
    const draft = composer?.text === hint ? "" : composer?.text ?? "";
    const back = toolbar && unique(inTinder, "navigationView", toolbar);
    const footer = unique(inTinder, "chatFooterContainer", root);
    const send = footer && unique(inTinder, "textMessageSendButton", footer);
    return { thread: { conversation: { name, messages: list ? chatMessages(inTinder, list) : [], draft },
      composer, back: back?.clickable && !back.disabled ? back : undefined,
      send: send?.clickable && !send.disabled ? send : undefined } };
  }

  const inbox = unique(inTinder, "match_list_view");
  const recycler = inbox && unique(inTinder, "matchListRecycler", inbox);
  if (recycler) {
    const rows: InboxRow[] = [];
    for (const node of inTinder) {
      if (!inside(node, recycler) || !node.clickable || node.disabled) continue;
      const kind = role(node, "matchRowView") ? "conversation"
        : role(node, "newMatchAvatarAndNameContainer") ? "match" : undefined;
      if (!kind) continue;
      const name = label(unique(inTinder, "matchName", node));
      if (name) rows.push({ node, name, kind, preview: label(unique(inTinder, "message", node)) || null });
    }
    return { inbox: rows };
  }

  const nav = unique(inTinder, "main_tab_layout");
  const tab = nav && unique(inTinder, "action_matches", nav);
  return { matchesTab: tab?.clickable && !tab.disabled ? tab : undefined };
}

async function waitForScreen<T>(phone: ChatPhone, pick: (view: Screen) => T | undefined, message: string): Promise<T> {
  for (let attempt = 0; attempt < MAX_SCREEN_READS; attempt++) {
    const result = pick(screen(await phone.read()));
    if (result !== undefined) return result;
  }
  throw new Error(message);
}

async function inboxFor(phone: ChatPhone, current: Screen): Promise<InboxRow[]> {
  if (current.inbox) return current.inbox;
  const back = current.thread?.back ?? current.closeProfile;
  if (back) {
    await phone.tap(tapPoint(back));
    current = await waitForScreen(phone, (view) => view.inbox || view.matchesTab ? view : undefined,
      "Tinder's Messages controls are unavailable.");
  }
  if (current.inbox) return current.inbox;
  if (!current.matchesTab) throw new Error("Open Tinder to use the chat tool.");
  await phone.tap(tapPoint(current.matchesTab));
  return waitForScreen(phone, (view) => view.inbox, "The Tinder Messages tab did not open.");
}

async function threadFor(phone: ChatPhone, current: Screen, name: string): Promise<Thread> {
  const expected = nameKey(name);
  if (current.thread && (!expected || nameKey(current.thread.conversation.name) === expected)) return current.thread;
  if (!expected) throw new Error("Open a Tinder conversation or pass the exact name from the Messages list.");
  const rows = await inboxFor(phone, current);
  const [row, other] = rows.filter((candidate) => nameKey(candidate.name) === expected);
  if (!row || other) throw new Error(other ? "More than one visible Tinder conversation has that name. Open the intended thread first."
    : "That name is unavailable in the visible Tinder Messages list.");
  await phone.tap(tapPoint(row.node));
  return waitForScreen(phone, (view) => {
    if (!view.thread) return undefined;
    if (nameKey(view.thread.conversation.name) !== expected) throw new Error("Tinder opened a different conversation.");
    return view.thread;
  }, "The Tinder conversation did not open.");
}

export async function manageTinderChat(args: Record<string, unknown>, phone: ChatPhone) {
  const { action, text } = args;
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (action !== "list" && action !== "read" && action !== "draft" && action !== "send") {
    throw new Error("Tinder chat needs action list, read, draft, or send.");
  }
  if ((action === "draft" || action === "send") && (!name || typeof text !== "string" || !text.trim() || [...text].length > TINDER_DRAFT_LIMIT)) {
    throw new Error(`Drafting or sending needs the recipient's exact name and 1 to ${TINDER_DRAFT_LIMIT} characters of text.`);
  }
  const current = screen(await phone.read());
  if (action === "list") {
    const rows = await inboxFor(phone, current);
    return { conversations: rows.map(({ name, preview, kind }) => ({ name, preview, kind })) };
  }
  const thread = await threadFor(phone, current, name);
  if (action === "read") return { conversation: thread.conversation };
  const draft = text as string;
  const expected = nameKey(name);
  const verifyThread = (view: Screen): Thread | undefined => {
    if (view.thread && nameKey(view.thread.conversation.name) !== expected) throw new Error("The Tinder conversation changed.");
    return view.thread;
  };
  if (action === "send") {
    const outgoingCount = (conversation: TinderConversation, settledOnly = false) => conversation.messages.filter(
      (message) => message.direction === "outgoing" && message.text === draft.trim() && (!settledOnly || !message.status),
    ).length;
    const unconfirmed = "Tinder did not confirm the send. Read the conversation to check its state before taking another action.";
    const saved = phone.sends?.receipt(expected, draft);
    if (saved?.state === "pending") {
      if (thread.conversation.draft || outgoingCount(thread.conversation, true) <= saved.before) throw new Error(unconfirmed);
      phone.sends?.confirm(expected, draft);
      return { conversation: thread.conversation, sent: true };
    }
    if (saved?.generation === phone.sends?.generation && saved?.state === "sent") return { conversation: thread.conversation, sent: true };
    if (thread.conversation.draft !== draft) throw new Error("Prepare the exact message in this Tinder composer before sending it.");
    if (!thread.send) throw new Error("The Tinder composer has no enabled Send button.");
    const before = outgoingCount(thread.conversation);
    phone.sends?.begin(expected, draft, before);
    try {
      await phone.tap(tapPoint(thread.send));
      const conversation = await waitForScreen(phone, (view) => {
        const sent = verifyThread(view);
        if (sent?.composer && sent.conversation.draft === "" && outgoingCount(sent.conversation, true) > before) return sent.conversation;
      }, unconfirmed);
      phone.sends?.confirm(expected, draft);
      return { conversation, sent: true };
    } catch (cause) {
      throw new Error(unconfirmed, { cause });
    }
  }
  if (thread.conversation.draft === draft) return { conversation: thread.conversation, drafted: true };
  if (thread.conversation.draft) throw new Error("The Tinder composer already contains a different draft.");
  if (!thread.composer?.clickable) throw new Error("The Tinder composer is unavailable.");
  if (!thread.composer.focused) await phone.tap(tapPoint(thread.composer));
  const ready = () => waitForScreen(phone, (view) => {
    const focused = verifyThread(view);
    if (focused?.conversation.draft) throw new Error("The Tinder composer changed before typing.");
    return focused?.composer?.focused ? true : undefined;
  }, "The Tinder composer did not take focus.");
  const conversation = await phone.typeDraft(draft, ready, () => waitForScreen(phone, (view) => {
    const edited = verifyThread(view)?.conversation;
    return edited?.draft === draft ? edited : undefined;
  }, "The Tinder composer did not retain the full draft. Read the thread before trying again."));
  return { conversation, drafted: true };
}
