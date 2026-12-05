import { parentPort } from "node:worker_threads";
import { computeBrightnessMap, type BrightnessRequest } from "./memory-brightness.js";
import { serveWorkerReader } from "./worker-threads.js";

serveWorkerReader(parentPort!, ({ dbPath, options }: BrightnessRequest) => computeBrightnessMap(dbPath, options));
