import { readFile } from "node:fs/promises";

const releaseTag = process.argv[2] ?? process.env.RELEASE_TAG;
const match = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(releaseTag ?? "");

if (match === null) {
  throw new Error("Release tag must match vX.Y.Z or vX.Y.Z-prerelease");
}

const files = ["package.json", "openclaw.plugin.json", "ooda.plugin.json"];
const [packageJson, ...manifests] = await Promise.all(files.map(readJson));
const releaseVersion = match[1];

if (packageJson.name !== "@unblocklabs/unblock-memory") {
  throw new Error(`Unexpected package name: ${String(packageJson.name)}`);
}
for (const [index, { version }] of [packageJson, ...manifests].entries()) {
  if (version !== releaseVersion) {
    throw new Error(`${files[index]} is ${String(version)}, release is ${releaseVersion}`);
  }
}

console.log(`Release versions match: ${releaseVersion}`);

async function readJson(path) {
  return JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), "utf8"));
}
