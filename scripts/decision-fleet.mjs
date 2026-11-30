#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function parseCsv(text) {
  const rows = []; let row = [], cell = "", quoted = false, closed = false;
  const endCell = () => { row.push(cell); cell = ""; closed = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else cell += c;
    } else if (c === '"' && !cell && !closed) quoted = true;
    else if (c === ",") endCell();
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endCell(); rows.push(row); row = [];
    } else { if (closed || c === '"') throw new Error("Malformed CSV"); cell += c; }
  }
  if (quoted) throw new Error("Unclosed CSV quote");
  if (cell || row.length || closed) { endCell(); rows.push(row); }
  return rows;
}

export function readRows(text) {
  const [header, ...rows] = parseCsv(text.replace(/^\uFEFF/, ""));
  if (header?.join(",") !== "agent,ssh_host,api_key") throw new Error("CSV header must be agent,ssh_host,api_key");
  const agents = new Set(), hosts = new Set();
  return rows.filter(row => row.some(cell => cell.trim())).map((row, index) => {
    const [agent, host, apiKey] = row.map(cell => cell.trim());
    if (row.length !== 3 || !/^[\w .-]{1,80}$/.test(agent) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/.test(host)) throw new Error(`Invalid label/SSH alias in row ${index + 2}`);
    if (agents.has(agent.toLowerCase()) || hosts.has(host.toLowerCase())) throw new Error("Duplicate agent or SSH host");
    agents.add(agent.toLowerCase()); hosts.add(host.toLowerCase());
    if (apiKey && (!/^[\x21-\x7e]{8,4096}$/.test(apiKey) || /["'`\\]/.test(apiKey) || /PASTE|REPLACE|YOUR_KEY/i.test(apiKey))) throw new Error(`Invalid or placeholder key in row ${index + 2}`);
    return { agent, host, apiKey };
  });
}

// No key, filename, host or CSV value is interpolated into this remote shell program.
const resultPrefix = "DECISION_FLEET_RESULT ";
const bootstrap = `let s='';for await(const c of process.stdin)s+=c;try{const p=JSON.parse(s);const m=await import('data:text/javascript;base64,'+p.source);console.log('${resultPrefix}'+JSON.stringify(await m.deploy(p.options)))}catch{console.log('${resultPrefix}'+JSON.stringify({status:'failed',stage:'bootstrap'}))}`;
export const remoteCommand = 'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec node --input-type=module -e ' + "'" + bootstrap.replaceAll("'", "'\\''") + "'";

export function safeReport(stdout) {
  const line = stdout.split("\n").findLast(line => line.startsWith(resultPrefix));
  const value = JSON.parse(line?.slice(resultPrefix.length) ?? "null");
  if (!value || !["planned", "configured", "unchanged", "failed"].includes(value.status)) throw new Error("Invalid host response");
  return { status: value.status,
    stage: ["inspect", "validate_patch", "write_key", "configure", "verify", "restart", "health", "complete", "bootstrap"].includes(value.stage) ? value.stage : "unknown",
    configChanged: value.configChanged === true, keyChanged: value.keyChanged === true,
    restart: ["not_needed", "required", "pending", "restarted"].includes(value.restart) ? value.restart : "unknown" };
}

/**
 * Operator limits from the environment (`0` = unlimited): CSV size, SSH alias resolution and per-host deploy timeouts,
 * and per-host output buffers, plus the remote `openclaw` command timeout/buffer forwarded to each host.
 */
export function fleetLimits(env = process.env) {
  const read = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
    return value;
  };
  return {
    maxCsvBytes: read("DECISION_FLEET_MAX_CSV_BYTES", 1_000_000),
    resolveTimeoutMs: read("DECISION_FLEET_RESOLVE_TIMEOUT_MS", 10_000),
    sshTimeoutMs: read("DECISION_FLEET_SSH_TIMEOUT_MS", 600_000),
    sshMaxBufferBytes: read("DECISION_FLEET_SSH_MAX_BUFFER_BYTES", 2_000_000),
    remoteCommandTimeoutMs: read("DECISION_FLEET_REMOTE_COMMAND_TIMEOUT_MS", 60_000),
    remoteMaxBufferBytes: read("DECISION_FLEET_REMOTE_MAX_BUFFER_BYTES", 2_000_000),
  };
}

export function main(args) {
  const [path, ...flags] = args;
  if (!path || path === "--help") {
    console.log("Usage: node scripts/decision-fleet.mjs KEYS.csv [--apply] [--restart]\nDefault: read-only dry-run for Codex LB (https://codex.unblocklabs.ai/v1/decisions). Blank keys are skipped. --restart requires --apply.\nLimits (0 = unlimited): DECISION_FLEET_MAX_CSV_BYTES, DECISION_FLEET_RESOLVE_TIMEOUT_MS, DECISION_FLEET_SSH_TIMEOUT_MS, DECISION_FLEET_SSH_MAX_BUFFER_BYTES, DECISION_FLEET_REMOTE_COMMAND_TIMEOUT_MS, DECISION_FLEET_REMOTE_MAX_BUFFER_BYTES.");
    return 0;
  }
  let apply = false;
  let restart = false;
  for (const flag of flags) {
    if (flag === "--apply") apply = true;
    else if (flag === "--restart") restart = true;
    else throw new Error("Invalid flags");
  }
  if (restart && !apply) throw new Error("Invalid flags");
  const limits = fleetLimits();
  const stat = statSync(path);
  if (!stat.isFile() || (limits.maxCsvBytes > 0 && stat.size > limits.maxCsvBytes) || (stat.mode & 0o077) || stat.uid !== process.getuid()) {
    throw new Error("CSV must be your private regular file (chmod 600), within DECISION_FLEET_MAX_CSV_BYTES");
  }
  const rows = readRows(readFileSync(path, "utf8"));
  const source = readFileSync(new URL("./decision-fleet-remote.mjs", import.meta.url)).toString("base64");
  // Resolve every endpoint before writes, catching aliases mapping to the same SSH user/host/port.
  const endpoints = new Set();
  for (const row of rows.filter(row => row.apiKey)) {
    const resolved = spawnSync("ssh", ["-G", row.host], { encoding: "utf8", timeout: limits.resolveTimeoutMs || undefined });
    if (resolved.status !== 0) throw new Error("Unable to resolve an SSH alias");
    const fields = Object.fromEntries(resolved.stdout.split("\n").map(line => { const at = line.indexOf(" "); return [line.slice(0, at), line.slice(at + 1)]; }));
    const endpoint = JSON.stringify([fields.hostname?.toLowerCase(), fields.user, fields.port]);
    if (endpoints.has(endpoint)) throw new Error("Multiple rows resolve to the same SSH endpoint");
    endpoints.add(endpoint);
  }
  let failed = false;
  const keys = rows.map(row => row.apiKey).filter(Boolean);
  for (const row of rows) {
    let result = { status: "skipped_blank" };
    if (row.apiKey) {
      const child = spawnSync("ssh", ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", row.host, remoteCommand], {
        input: JSON.stringify({ source, options: { apiKey: row.apiKey, apply, restart,
          commandTimeoutMs: limits.remoteCommandTimeoutMs, maxBufferBytes: limits.remoteMaxBufferBytes } }),
        encoding: "utf8", timeout: limits.sshTimeoutMs || undefined, maxBuffer: limits.sshMaxBufferBytes || Infinity,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (child.status !== 0 || child.error) result = { status: "failed", stage: "ssh_or_timeout" };
      else { try { result = safeReport(child.stdout); } catch { result = { status: "failed", stage: "host_response" }; } }
    }
    failed ||= result.status === "failed";
    let output = JSON.stringify({ agent: row.agent, ssh_host: row.host, ...result });
    for (const key of keys) output = output.replaceAll(key, "[REDACTED]");
    console.log(output);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch { console.error("Fleet setup stopped: check CSV format, private permissions, flags and unique SSH targets. No raw diagnostics are printed because they may contain keys."); process.exitCode = 1; }
}
