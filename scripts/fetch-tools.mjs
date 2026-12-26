#!/usr/bin/env node
// Downloads and stages the bundled adb + scrcpy tools used by Android Deck.
//
// The archives are pinned by version and SHA-256. Downloads are cached in
// src-tauri/.tools-cache and extracted into src-tauri/resources/tools, which is
// gitignored and bundled into the Tauri installer.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = path.join(ROOT, "src-tauri", ".tools-cache");
const RESOURCES_DIR = path.join(ROOT, "src-tauri", "resources", "tools");

const TOOLS = {
  adb: {
    version: "37.0.1",
    url: "https://dl.google.com/android/repository/platform-tools_r37.0.1-win.zip",
    sha256: "45f4d63113e895ebde0c90f194099a4676b6ac653bd28d54314a9e022bbc1a99",
    archive: "platform-tools_r37.0.1-win.zip",
    root: "platform-tools",
  },
  scrcpy: {
    version: "4.1",
    url: "https://github.com/Genymobile/scrcpy/releases/download/v4.1/scrcpy-win64-v4.1.zip",
    sha256: "5b12172b3264b2889f4583ee64752ce832e29bc8b1089dca81093459697165db",
    archive: "scrcpy-win64-v4.1.zip",
    root: "scrcpy-win64-v4.1",
  },
};

// Only the files adb needs at runtime (plus its license/version info).
const ADB_FILES = [
  "adb.exe",
  "AdbWinApi.dll",
  "AdbWinUsbApi.dll",
  "libwinpthread-1.dll",
  "NOTICE.txt",
  "source.properties",
];

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function download(tool, dest) {
  process.stdout.write(`Downloading ${tool.archive} ... `);
  const response = await fetch(tool.url, {
    headers: { "User-Agent": "android-deck-build" },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} downloading ${tool.url}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const digest = sha256(buffer);
  if (digest !== tool.sha256) {
    throw new Error(
      `SHA-256 mismatch for ${tool.url}\n  expected ${tool.sha256}\n  got      ${digest}`,
    );
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  fs.writeFileSync(part, buffer);
  fs.renameSync(part, dest);
  console.log(`ok (${(buffer.length / 1024 / 1024).toFixed(1)} MB)`);
}

async function ensureArchive(tool) {
  const dest = path.join(CACHE_DIR, tool.archive);
  if (fs.existsSync(dest)) {
    const buffer = fs.readFileSync(dest);
    if (sha256(buffer) === tool.sha256) {
      console.log(`Using cached ${tool.archive}`);
      return dest;
    }
    console.log(`Cached ${tool.archive} is stale, re-downloading`);
    fs.rmSync(dest, { force: true });
  }
  await download(tool, dest);
  return dest;
}

function extract(archive, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const result = spawnSync("tar", ["-xf", archive, "-C", outDir], {
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`tar exited with code ${result.status}`);
  }
}

function copyDirectory(source, target) {
  fs.cpSync(source, target, { recursive: true });
}

function validate(target) {
  const adb = spawnSync(path.join(target, "adb", "adb.exe"), ["version"], {
    encoding: "utf8",
  });
  if (adb.error || adb.status !== 0) {
    throw new Error(`adb validation failed: ${adb.error || adb.stderr}`);
  }
  console.log(adb.stdout.split(/\r?\n/)[0].trim());

  const scrcpy = spawnSync(
    path.join(target, "scrcpy", "scrcpy.exe"),
    ["--version"],
    { encoding: "utf8" },
  );
  if (scrcpy.error || scrcpy.status !== 0) {
    throw new Error(`scrcpy validation failed: ${scrcpy.error || scrcpy.stderr}`);
  }
  console.log(scrcpy.stdout.split(/\r?\n/)[0].trim());
}

function isUpToDate() {
  const manifestPath = path.join(RESOURCES_DIR, "manifest.json");
  if (!fs.existsSync(manifestPath)) return false;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (
      manifest.adb?.version !== TOOLS.adb.version ||
      manifest.adb?.sha256 !== TOOLS.adb.sha256 ||
      manifest.scrcpy?.version !== TOOLS.scrcpy.version ||
      manifest.scrcpy?.sha256 !== TOOLS.scrcpy.sha256
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return (
    fs.existsSync(path.join(RESOURCES_DIR, "adb", "adb.exe")) &&
    fs.existsSync(path.join(RESOURCES_DIR, "scrcpy", "scrcpy.exe")) &&
    fs.existsSync(path.join(RESOURCES_DIR, "scrcpy", "scrcpy-server"))
  );
}

async function main() {
  if (isUpToDate()) {
    console.log(
      `Bundled tools already up to date (adb ${TOOLS.adb.version}, scrcpy ${TOOLS.scrcpy.version})`,
    );
    return;
  }

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const adbArchive = await ensureArchive(TOOLS.adb);
  const scrcpyArchive = await ensureArchive(TOOLS.scrcpy);

  const tempDir = fs.mkdtempSync(path.join(CACHE_DIR, "extract-"));
  try {
    extract(adbArchive, tempDir);
    extract(scrcpyArchive, tempDir);

    const adbRoot = path.join(tempDir, TOOLS.adb.root);
    const scrcpyRoot = path.join(tempDir, TOOLS.scrcpy.root);
    if (!fs.existsSync(adbRoot)) {
      throw new Error(`Expected ${TOOLS.adb.root}/ inside ${TOOLS.adb.archive}`);
    }
    if (!fs.existsSync(scrcpyRoot)) {
      throw new Error(
        `Expected ${TOOLS.scrcpy.root}/ inside ${TOOLS.scrcpy.archive}`,
      );
    }

    fs.rmSync(RESOURCES_DIR, { recursive: true, force: true });
    const adbTarget = path.join(RESOURCES_DIR, "adb");
    const scrcpyTarget = path.join(RESOURCES_DIR, "scrcpy");
    fs.mkdirSync(adbTarget, { recursive: true });
    for (const file of ADB_FILES) {
      const source = path.join(adbRoot, file);
      if (fs.existsSync(source)) {
        fs.copyFileSync(source, path.join(adbTarget, file));
      }
    }
    copyDirectory(scrcpyRoot, scrcpyTarget);

    const manifest = {
      adb: {
        version: TOOLS.adb.version,
        sha256: TOOLS.adb.sha256,
        source: TOOLS.adb.url,
      },
      scrcpy: {
        version: TOOLS.scrcpy.version,
        sha256: TOOLS.scrcpy.sha256,
        source: TOOLS.scrcpy.url,
      },
    };
    fs.writeFileSync(
      path.join(RESOURCES_DIR, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

    validate(RESOURCES_DIR);
    console.log(
      `Tools staged in ${path.relative(ROOT, RESOURCES_DIR)} (adb ${TOOLS.adb.version}, scrcpy ${TOOLS.scrcpy.version})`,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`fetch-tools failed: ${error.message}`);
  process.exit(1);
});
