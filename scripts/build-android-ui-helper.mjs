import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sdk = process.env.ANDROID_HOME;
if (!sdk) throw new Error("Set ANDROID_HOME to an Android SDK with platforms;android-36 and build-tools;36.0.0.");
const platform = join(sdk, "platforms", "android-36", "android.jar");
const tools = join(sdk, "build-tools", "36.0.0");
const exe = process.platform === "win32" ? ".exe" : "";
const java = (name) => process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", name + exe) : name + exe;
const run = (file, ...args) => execFileSync(file, args, { stdio: "inherit" });
const output = join(root, "dist-native", "android-ui-helper");
const key = join(output, "local-signing.p12");
const source = join(root, "packages", "android-ui-helper");
const work = mkdtempSync(join(tmpdir(), "openmaus-android-ui-"));

try {
  const classes = join(work, "classes");
  const dex = join(work, "dex");
  const jar = join(work, "classes.jar");
  const apk = join(work, "unsigned.apk");
  const aligned = join(work, "aligned.apk");
  const signed = join(work, "openmausbot-ui-helper.apk");
  const apksigner = join(tools, "lib", "apksigner.jar");
  for (const dir of [classes, dex, output]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  run(java("javac"), "--release", "17", "-classpath", platform, "-d", classes, join(source, "ProfileReader.java"));
  run(java("jar"), "cf", jar, "-C", classes, ".");
  run(java("java"), "-cp", join(tools, "lib", "d8.jar"), "com.android.tools.r8.D8", "--lib", platform, "--min-api", "26", "--output", dex, jar);
  run(join(tools, "aapt2" + exe), "link", "-I", platform, "--manifest", join(source, "AndroidManifest.xml"), "-o", apk);
  run(java("jar"), "uf", apk, "-C", dex, "classes.dex");
  run(join(tools, "zipalign" + exe), "-f", "4", apk, aligned);
  if (!existsSync(key)) {
    run(java("keytool"), "-genkeypair", "-keystore", key, "-storetype", "PKCS12", "-storepass", "android", "-keypass", "android",
      "-alias", "openmausbot-ui", "-dname", "CN=OpenMausBot Android UI Helper", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000");
    chmodSync(key, 0o600);
  }
  run(java("java"), "-jar", apksigner, "sign", "--ks", key, "--ks-pass", "pass:android", "--out", signed, aligned);
  run(java("java"), "-jar", apksigner, "verify", signed);
  const file = join(output, "openmausbot-ui-helper.apk");
  copyFileSync(signed, file);
  console.log(file);
} finally {
  rmSync(work, { recursive: true, force: true });
}
