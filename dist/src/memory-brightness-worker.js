import { parentPort } from "node:worker_threads";
import { computeBrightnessMap } from "./memory-brightness.js";
import { serveWorkerReader } from "./worker-threads.js";
serveWorkerReader(parentPort, ({ dbPath, options }) => computeBrightnessMap(dbPath, options));
