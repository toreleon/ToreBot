import type { ServerResponse } from "node:http";

import { ANDROID_PROFILE_VIEW, ANDROID_TINDER_CHAT, ANDROID_TINDER_PROFILE, type AndroidEmulatorClaim } from "../../shared/android-emulator.ts";
import { CONTROL_WAIT_MS } from "../control-client.ts";
import type { json } from "../harness/http.ts";
import type { PhoneHold } from "../phone-screen/hold.ts";
import type { TurnOwner, TurnResources } from "../turn-resources.ts";
import { PASS } from "./table.ts";

const PHONE = "computer:phone";

export interface PhoneGateContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof json;
  turn: TurnOwner;
  requireActive: () => void;
  personTurn?: boolean;
  /** The claim's JSON body. `{ "wait": false }` comes from the middle of a tool call, which cannot wait for a person. */
  readBody: () => Promise<unknown>;
  /** Aborts when the bot's request is gone. */
  signal: AbortSignal;
}

type ClaimContext = Pick<PhoneGateContext, "turn" | "requireActive" | "personTurn" | "signal">;
type EmulatorClaim = { ok: true } | { ok: false; status: number; reason?: string; error?: string };

export function createPhoneGate(deps: {
  enabled: () => boolean;
  hold: Pick<PhoneHold, "held" | "wait" | "release">;
  resources: Pick<TurnResources, "holder">;
  claim: (owner: TurnOwner, resource: string) => boolean;
  target?: { path: string; resource: string };
  automaticHandoff?: boolean;
  waitForClaim?: (ctx: ClaimContext) => Promise<boolean>;
}) {
  const { path, resource } = deps.target ?? { path: "/api/internal/phone/claim", resource: PHONE };
  let handedBackTo: Pick<TurnOwner, "threadId" | "generation"> | undefined;
  const wasHandedBack = (turn: TurnOwner) => handedBackTo?.threadId === turn.threadId && handedBackTo.generation === turn.generation;
  const takeHandBack = (turn: TurnOwner): boolean => {
    if (!wasHandedBack(turn)) return false;
    handedBackTo = undefined;
    return true;
  };

  async function reserve(ctx: ClaimContext, body: AndroidEmulatorClaim | null): Promise<EmulatorClaim> {
    ctx.requireActive();
    ctx.signal.throwIfAborted();
    const midCall = body?.wait === false;
    if (!midCall && body?.tool === "status") return { ok: true };
    const tool = midCall ? undefined : body?.tool;
    if (tool === ANDROID_TINDER_PROFILE && !ctx.personTurn) return { ok: false, status: 403, error: "Ask Tinder Bot to update your profile in a chat." };
    if (midCall && deps.hold.held) return { ok: false, status: 423, reason: "person" };
    const owner = deps.resources.holder(resource);
    if (midCall && deps.waitForClaim && (owner?.threadId !== ctx.turn.threadId || owner.generation !== ctx.turn.generation)) {
      return { ok: false, status: 423, reason: "handed-back" };
    }
    if (!deps.claim(ctx.turn, resource) && (midCall || !await deps.waitForClaim?.(ctx))) {
      return { ok: false, status: 409, error: "another thread is using the phone" };
    }
    ctx.requireActive();
    deps.hold.release();
    if (tool === "read_screen" || tool === "screenshot" || tool === "open_app" || tool === ANDROID_PROFILE_VIEW || tool === ANDROID_TINDER_CHAT || tool === ANDROID_TINDER_PROFILE) takeHandBack(ctx.turn);
    if (wasHandedBack(ctx.turn)) return { ok: false, status: 423, reason: "handed-back" };
    return { ok: true };
  }

  return {
    reserve,
    requireRead(owner: TurnOwner) {
      handedBackTo = owner;
    },
    /** For the hold's `onChange`: the turn that has the phone when a person's hold ends must read the screen again before it acts. */
    holdChanged(held: boolean): void {
      if (held && !deps.automaticHandoff) return;
      const holder = deps.resources.holder(resource);
      handedBackTo = holder && { threadId: holder.threadId, generation: holder.generation };
    },

    async internal(ctx: PhoneGateContext): Promise<typeof PASS | void> {
      if (ctx.method !== "POST" || ctx.path !== path) return PASS;
      ctx.requireActive();
      if (deps.enabled()) {
        const body = (await ctx.readBody()) as AndroidEmulatorClaim | null;
        if (deps.automaticHandoff) {
          if (ctx.signal.aborted) return;
          const claim = await reserve(ctx, body);
          if (!claim.ok) return ctx.json(ctx.res, claim.status, { ...(claim.reason ? { reason: claim.reason } : {}), ...(claim.error ? { error: claim.error } : {}) });
          return ctx.json(ctx.res, 200, body?.tool === "status" ? { allowed: true } : { claimed: true });
        }
        const midCall = body?.wait === false;
        const waited = midCall && deps.hold.held ? "held" : await deps.hold.wait(ctx.signal, CONTROL_WAIT_MS);
        if (waited === "held") return ctx.json(ctx.res, 423, { reason: "person" });
        if (waited === "handed-back") {
          takeHandBack(ctx.turn);
          return ctx.json(ctx.res, 423, { reason: "handed-back" });
        }
        ctx.requireActive();
        if (takeHandBack(ctx.turn)) return ctx.json(ctx.res, 423, { reason: "handed-back" });
      }
      if (!deps.claim(ctx.turn, resource)) return ctx.json(ctx.res, 409, { error: "another thread is using the phone" });
      return ctx.json(ctx.res, 200, { claimed: true });
    },
  };
}
