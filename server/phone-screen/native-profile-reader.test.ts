import { describe, expect, it, vi } from "vitest";

import { decodeProfileNodes, openNativeProfileReader, readNativeDisplay } from "./native-profile-reader.ts";

const node = {
  packageName: "com.tinder", id: "", className: "android.view.View", text: "", description: "",
  bounds: [0, 10, 600, 900], scrollable: false, clickable: false, parent: -1,
};

describe("native Android profile reads", () => {
  it("preserves parent relationships and Unicode text", () => {
    const [root, text] = decodeProfileNodes(JSON.stringify([
      { ...node, id: "com.tinder:id/user_rec_sparks_profile" },
      { ...node, parent: 0 },
      { ...node, text: "Hikes & cafés\n映画\u2028🌿", parent: 1 },
    ]));
    expect(text?.text).toBe("Hikes & cafés\n映画\u2028🌿");
    expect(text?.parent?.parent).toBe(root);
  });

  it("rejects nodes outside Tinder and invalid parent references", () => {
    expect(() => decodeProfileNodes(JSON.stringify([{ ...node, packageName: "com.android.settings" }]))).toThrow("Invalid Android profile UI node");
    expect(() => decodeProfileNodes(JSON.stringify([{ ...node, parent: 0 }]))).toThrow("Invalid Android profile UI node");
  });

  it("checks phone control before looking for the helper", async () => {
    const run = vi.fn();
    const checkClaim = vi.fn().mockRejectedValue(new Error("The person has control."));
    await expect(openNativeProfileReader({ adbPath: process.execPath, adbArgs: [], run, checkClaim })).rejects.toThrow("The person has control");
    expect(run).not.toHaveBeenCalled();
  });

  it("assembles the Android display tree and keeps it scoped to the selected app", async () => {
    const scope = { id: 42, androidUser: 5, packageName: "com.example.phone" };
    const response = (packageName: string) => {
      const encoded = Buffer.from(JSON.stringify([{ ...node, packageName, text: "Tiếng Việt" }])).toString("base64");
      const chunks = [...encoded.matchAll(/.{1,24}/g)].map(([chunk]) => `INSTRUMENTATION_STATUS: phoneNodes=${chunk}\r\nINSTRUMENTATION_STATUS_CODE: 0`);
      return Buffer.from(chunks.join("\r\n") + "\r\nINSTRUMENTATION_CODE: -1\r\n");
    };
    const run = vi.fn().mockResolvedValueOnce(response(scope.packageName)).mockResolvedValueOnce(response("com.android.settings"));
    await expect(readNativeDisplay(run, scope)).resolves.toMatchObject([{ text: "Tiếng Việt", packageName: scope.packageName }]);
    await expect(readNativeDisplay(run, scope)).rejects.toThrow("Invalid Android profile UI node");
    expect(run.mock.calls[0][0]).toEqual(expect.arrayContaining(["--user", "5", "display", "42", "package", scope.packageName]));
  });
});
