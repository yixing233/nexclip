import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { activateRelease } from "./publish-direct.mjs";

const bytes = Buffer.from("APK fixture");
const release = {
  version: "20261204.01", tag_name: "v20261204.01", name: "Android release",
  body: "Android notes", filename: "NexClip_v20261204.01_Android.apk",
  url: "https://nexclip.157342.xyz/releases/NexClip_v20261204.01_Android.apk",
  html_url: "https://github.com/yixing233/nexclip/releases/tag/v20261204.01",
  size: bytes.length, file_size_bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "nexclip-android-publish-"));
  const stagedName = `.android-upload-${randomUUID()}.part`;
  const manifest = {
    version: "20261112.01", custom: { value: 42 },
    android: { version: "20261005.01" }, windows: { version: "20261112.01" },
    windowsTauri: { version: "2.0.3.1", sha256: "unchanged" },
  };
  writeFileSync(join(directory, "version.json"), JSON.stringify(manifest));
  writeFileSync(join(directory, stagedName), bytes);
  t.after(() => {
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  });
  return { directory, stagedName, release, manifest };
}

test("publishes verified APK while preserving every other channel and original manifest backup", (t) => {
  const input = fixture(t);
  const result = activateRelease(input);
  const actual = JSON.parse(readFileSync(join(input.directory, "version.json")));
  assert.deepEqual(actual, { ...input.manifest, android: release });
  assert.deepEqual(readFileSync(join(input.directory, release.filename)), bytes);
  assert.deepEqual(JSON.parse(readFileSync(result.backup)), input.manifest);
});

test("three-part releases keep the date bridge intact and freeze its channel", (t) => {
  const input = fixture(t);
  const next = JSON.parse(JSON.stringify(release).replaceAll(release.version, "1.0.0"));
  assert.throws(() => activateRelease({ ...input, release: next }), /bridge/);
  input.manifest.android = release;
  writeFileSync(join(input.directory, "version.json"), JSON.stringify(input.manifest));
  const payload = Buffer.from(JSON.stringify({ platform: "android", ...release })).toString("base64");
  for (const file of ["stable-android.json", "stable-android-v2.json"]) {
    writeFileSync(join(input.directory, file), JSON.stringify({ payload }));
  }
  activateRelease({ ...input, release: next });
  const actual = JSON.parse(readFileSync(join(input.directory, "version.json")));
  assert.deepEqual(actual, { ...input.manifest, androidV2: next });
  writeFileSync(join(input.directory, input.stagedName), bytes);
  assert.throws(() => activateRelease(input), /frozen/);
  for (const version of ["1.0", "1.00.1", "1.0.0-beta", "1.0.0.1"]) {
    const invalid = JSON.parse(JSON.stringify(release).replaceAll(release.version, version));
    assert.throws(() => activateRelease({ ...input, release: invalid }), /metadata/);
  }
});

test("rejects changed upload without altering the manifest", (t) => {
  const input = fixture(t);
  writeFileSync(join(input.directory, input.stagedName), "wrong APK");
  assert.throws(() => activateRelease(input), /integrity mismatch/);
  assert.deepEqual(JSON.parse(readFileSync(join(input.directory, "version.json"))), input.manifest);
});

test("rejects a conflicting existing APK", (t) => {
  const input = fixture(t);
  writeFileSync(join(input.directory, release.filename), "different APK");
  assert.throws(() => activateRelease(input), /different APK/);
  assert.deepEqual(JSON.parse(readFileSync(join(input.directory, "version.json"))), input.manifest);
});

test("repeated publication of identical bytes succeeds", (t) => {
  const input = fixture(t);
  activateRelease(input);
  writeFileSync(join(input.directory, input.stagedName), bytes);
  activateRelease(input);
  assert.deepEqual(readFileSync(join(input.directory, release.filename)), bytes);
});

test("rejects invalid metadata, directory traversal and malformed manifest", (t) => {
  const input = fixture(t);
  assert.throws(() => activateRelease({ ...input, release: { ...release, filename: "../app.apk" } }), /metadata/);
  assert.throws(() => activateRelease({ ...input, stagedName: "../upload.part" }), /filename/);
  writeFileSync(join(input.directory, "version.json"), "[]");
  assert.throws(() => activateRelease(input), /existing release manifest/);
});
