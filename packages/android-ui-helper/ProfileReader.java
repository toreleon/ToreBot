package org.openmausbot.uireader;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Base64;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.TimeoutException;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public final class ProfileReader extends Instrumentation {
    private static final String TINDER = "com.tinder";
    private static final String PROFILE_ID = "com.tinder:id/user_rec_sparks_profile";
    private static final int LIMIT = 2400;
    private static final int MAX_BYTES = 4 * 1024 * 1024;
    private int port;
    private String token;
    private int displayId;
    private String packageName;

    @Override
    public void onCreate(Bundle args) {
        super.onCreate(args);
        port = Integer.parseInt(args.getString("port", "0"));
        token = args.getString("token", "");
        displayId = Integer.parseInt(args.getString("display", "-1"));
        packageName = args.getString("package", "");
        start();
    }

    @Override
    public void onStart() {
        final Bundle result = new Bundle();
        int code = Activity.RESULT_CANCELED;
        try {
            UiAutomation automation = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            if (automation == null) throw new IllegalStateException("Android UI automation is unavailable");
            AccessibilityServiceInfo service = automation.getServiceInfo();
            service.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                    | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
            if (displayId >= 0) service.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            automation.setServiceInfo(service);
            if (displayId >= 0) reportDisplay(automation);
            else readProfiles(automation);
            code = Activity.RESULT_OK;
        } catch (IOException | JSONException | RuntimeException error) {
            result.putString("error", error.getClass().getSimpleName());
        } finally {
            finish(code, result);
        }
    }

    private void reportDisplay(UiAutomation automation) throws IOException, JSONException {
        JSONArray tree = displayTree(automation);
        long deadline = SystemClock.uptimeMillis() + 2_000;
        while (tree.length() == 0 && SystemClock.uptimeMillis() < deadline) {
            SystemClock.sleep(100);
            tree = displayTree(automation);
        }
        byte[] bytes = tree.toString().getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_BYTES) throw new IOException("Android accessibility tree exceeds frame limit");
        String text = Base64.encodeToString(bytes, Base64.NO_WRAP);
        for (int first = 0; first < text.length(); first += 32768) {
            Bundle status = new Bundle();
            status.putString("phoneNodes", text.substring(first, Math.min(first + 32768, text.length())));
            sendStatus(0, status);
        }
    }

    private void readProfiles(UiAutomation automation) throws IOException, JSONException {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 5_000);
            socket.setSoTimeout(15_000);
            try (BufferedInputStream in = new BufferedInputStream(socket.getInputStream());
                    DataOutputStream out = new DataOutputStream(new BufferedOutputStream(socket.getOutputStream()))) {
                send(out, "openmausbot-profile/1 " + token);
                while (in.read() == 'r') send(out, profile(automation).toString());
            }
        }
    }

    private static JSONArray profile(UiAutomation automation) throws JSONException {
        try {
            automation.waitForIdle(120, 1500);
        } catch (TimeoutException ignored) {}
        JSONArray nodes = new JSONArray();
        AccessibilityNodeInfo root = automation.getRootInActiveWindow();
        if (root == null) return nodes;
        try {
            if (TINDER.contentEquals(value(root.getPackageName()))) {
                for (AccessibilityNodeInfo detail : root.findAccessibilityNodeInfosByViewId(PROFILE_ID)) {
                    try {
                        collect(detail, nodes, -1, 0, TINDER, false);
                    } finally {
                        detail.recycle();
                    }
                }
            }
            return nodes;
        } finally {
            root.recycle();
        }
    }

    private JSONArray displayTree(UiAutomation automation) throws JSONException {
        if (Build.VERSION.SDK_INT < 30) throw new IllegalStateException("Android 11 or later is required");
        JSONArray nodes = new JSONArray();
        List<AccessibilityWindowInfo> windows = automation.getWindowsOnAllDisplays().get(displayId);
        if (windows == null) return nodes;
        for (AccessibilityWindowInfo window : windows) {
            try {
                if (window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                AccessibilityNodeInfo root = window.getRoot();
                if (root == null) continue;
                try {
                    collect(root, nodes, -1, 0, packageName, true);
                } finally {
                    root.recycle();
                }
            } finally {
                window.recycle();
            }
        }
        return nodes;
    }

    private static void collect(AccessibilityNodeInfo node, JSONArray nodes, int parent, int depth,
            String packageName, boolean editable)
            throws JSONException {
        if (depth >= 80 || nodes.length() >= LIMIT || !node.isVisibleToUser() || node.isPassword()
                || (!editable && node.isEditable()) || !packageName.contentEquals(value(node.getPackageName()))) return;

        Rect rect = new Rect();
        node.getBoundsInScreen(rect);
        int index = nodes.length();
        nodes.put(new JSONObject()
                .put("packageName", packageName)
                .put("id", value(node.getViewIdResourceName()))
                .put("className", value(node.getClassName()))
                .put("text", value(node.getText()))
                .put("description", value(node.getContentDescription()))
                .put("bounds", new JSONArray().put(rect.left).put(rect.top).put(rect.right).put(rect.bottom))
                .put("scrollable", node.isScrollable())
                .put("clickable", node.isClickable())
                .put("focused", node.isFocused())
                .put("disabled", !node.isEnabled())
                .put("parent", parent));
        for (int i = 0; i < node.getChildCount() && nodes.length() < LIMIT; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) {
                try {
                    collect(child, nodes, index, depth + 1, packageName, editable);
                } finally {
                    child.recycle();
                }
            }
        }
    }

    private static String value(CharSequence value) {
        if (value == null) return "";
        return value.subSequence(0, Math.min(4096, value.length())).toString();
    }

    private static void send(DataOutputStream out, String message) throws IOException {
        byte[] bytes = message.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_BYTES) throw new IOException("Profile accessibility tree exceeds frame limit");
        out.writeInt(bytes.length);
        out.write(bytes);
        out.flush();
    }
}
