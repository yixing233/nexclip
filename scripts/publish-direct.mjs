import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const origin = "https://nexclip.157342.xyz";
const repository = "yixing233/nexclip";
const remoteDirectory = "/var/www/nexclip-server/releases";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function channelFor(version) {
  if (typeof version !== "string") return null;
  if (/^\d{8}\.\d{2}$/.test(version)) return "android";
  if (/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version)) return "androidV2";
  return null;
}

function validateRelease(release) {
  if (!channelFor(release.version)
    || release.tag_name !== `v${release.version}`
    || release.filename !== `NexClip_v${release.version}_Android.apk`
    || release.url !== `${origin}/releases/${release.filename}`
    || release.html_url !== `https://github.com/${repository}/releases/tag/v${release.version}`
    || !/^[a-f0-9]{64}$/.test(release.sha256)
    || !Number.isSafeInteger(release.size) || release.size <= 0
    || release.file_size_bytes !== release.size) {
    throw new Error("Invalid Android release metadata");
  }
}

export function activateRelease({ directory, stagedName, release }) {
  validateRelease(release);
  if (!/^\.android-upload-[a-f0-9-]+\.part$/.test(stagedName)) {
    throw new Error("Invalid upload staging filename");
  }
  const root = realpathSync(directory);
  const manifestPath = join(root, "version.json");
  const original = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(original);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Invalid existing release manifest");
  }
  const stagedPath = join(root, stagedName);
  const bytes = readFileSync(stagedPath);
  if (bytes.length !== release.size || digest(bytes) !== release.sha256) {
    throw new Error("Uploaded APK integrity mismatch");
  }
  const apkPath = join(root, release.filename);
  if (existsSync(apkPath) && digest(readFileSync(apkPath)) !== release.sha256) {
    throw new Error("A different APK already exists for this version");
  }
  const operation = randomUUID();
  const backup = `${manifestPath}.bak-android-${operation}`;
  const temporary = `${manifestPath}.${operation}.tmp`;
  // Keep the last date-based bridge reachable by pre-migration clients.
  const channel = channelFor(release.version);
  if (channel === "android" && manifest.androidV2) throw new Error("Legacy Android channel is frozen");
  if (channel === "androidV2" && !manifest.androidV2) {
    // Both signed origin files must still point to the same deployed bridge before freezing android.
    const legacy = join(root, "stable-android.json");
    const v2 = join(root, "stable-android-v2.json");
    if (!existsSync(v2) || !existsSync(legacy) || !readFileSync(v2).equals(readFileSync(legacy))) {
      throw new Error("Publish the date-based bridge on both channels first");
    }
    const envelope = JSON.parse(readFileSync(v2, "utf8"));
    const bridge = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));
    if (bridge.platform !== "android" || channelFor(bridge.version) !== "android"
      || bridge.version !== manifest.android?.version || bridge.sha256 !== manifest.android.sha256) {
      throw new Error("Android bridge metadata mismatch");
    }
  }
  const nextManifest = { ...manifest, [channel]: release };
  copyFileSync(manifestPath, backup);
  writeFileSync(temporary, `${JSON.stringify(nextManifest, null, 2)}\n`, { flag: "wx", mode: 0o644 });
  if (readFileSync(manifestPath, "utf8") !== original) {
    unlinkSync(temporary);
    throw new Error("Release manifest changed during publication; retry with the current manifest");
  }
  if (existsSync(apkPath)) unlinkSync(stagedPath);
  else renameSync(stagedPath, apkPath);
  renameSync(temporary, manifestPath);
  return { version: release.version, filename: release.filename, sha256: release.sha256, backup };
}

async function publicManifest() {
  const response = await fetch(`${origin}/releases/version.json`, {
    cache: "no-store", signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Manifest HTTP ${response.status}`);
  return response.json();
}

async function publish(version, host = "root@47.116.39.247") {
  const channel = channelFor(version);
  if (!channel || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(host)) {
    throw new Error("Usage: node scripts/publish-direct.mjs --publish YYYYMMDD.NN|MAJOR.MINOR.PATCH [SSH_HOST]");
  }
  const filename = `NexClip_v${version}_Android.apk`;
  const apk = fileURLToPath(new URL("../app/build/outputs/apk/release/app-release.apk", import.meta.url));
  const bytes = readFileSync(apk);
  const sha256 = digest(bytes);
  const github = JSON.parse(execFileSync("gh", ["release", "view", `v${version}`, "--repo", repository,
    "--json", "tagName,isDraft,isPrerelease,assets"], { encoding: "utf8" }));
  const asset = github.assets.find((item) => item.name === filename);
  if (github.isDraft || github.isPrerelease || github.tagName !== `v${version}`
    || !asset || asset.digest !== `sha256:${sha256}` || asset.size !== bytes.length) {
    throw new Error("Local APK does not match the published GitHub release");
  }
  const release = {
    version, tag_name: `v${version}`, name: `NexClip v${version} - Android`,
    body: readFileSync(new URL(`../docs/releases/v${version}.md`, import.meta.url), "utf8").trim(),
    html_url: `https://github.com/${repository}/releases/tag/v${version}`,
    filename, url: `${origin}/releases/${filename}`, size: bytes.length,
    file_size_bytes: bytes.length, sha256,
  };
  validateRelease(release);
  const before = await publicManifest();
  const stagedName = `.android-upload-${randomUUID()}.part`;
  const sshOptions = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
  console.log(`Uploading ${filename} (${bytes.length} bytes)`);
  execFileSync("scp", [...sshOptions, apk, `${host}:${remoteDirectory}/${stagedName}`], { stdio: "inherit" });
  const payload = { directory: remoteDirectory, stagedName, release };
  const remoteSource = `${readFileSync(new URL(import.meta.url), "utf8")}\nconsole.log(JSON.stringify(activateRelease(${JSON.stringify(payload)})));\n`;
  const result = execFileSync("ssh", [...sshOptions, host, "node --input-type=module"], {
    input: remoteSource, encoding: "utf8", timeout: 60000,
  });
  console.log(result.trim());
  const after = await publicManifest();
  const { [channel]: previousAndroid, ...previousChannels } = before;
  const { [channel]: publishedAndroid, ...currentChannels } = after;
  if (!isDeepStrictEqual(previousChannels, currentChannels) || !isDeepStrictEqual(publishedAndroid, release)) {
    throw new Error("Public manifest verification failed");
  }
  const download = await fetch(release.url, { signal: AbortSignal.timeout(60000) });
  if (!download.ok) throw new Error(`APK HTTP ${download.status}`);
  const downloaded = Buffer.from(await download.arrayBuffer());
  if (downloaded.length !== release.size || digest(downloaded) !== sha256) {
    throw new Error("Public APK integrity mismatch");
  }
  console.log("Verified: direct manifest, preserved channels, public APK size and SHA-256");
}

if (process.argv[2] === "--publish") await publish(process.argv[3], process.argv[4]);
