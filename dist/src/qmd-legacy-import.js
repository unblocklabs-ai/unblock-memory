import { resolve } from "node:path";
export function legacySources(legacy) {
    return (legacy?.collections ?? []).map(name => ({
        collection: `legacy-${name}`, corpus: `legacy-${name}`, kind: "legacy",
        root: "", watchPath: "", configuredPath: legacy.indexPath, pattern: "**/*",
    }));
}
/** Receipt and projected documents commit together; the source index is never opened for writing. */
export async function prepareOodaCollections(store, indexPath, agentId, sources, projectedCollections, legacy, signal) {
    const db = store.internal.db;
    if (legacy && resolve(indexPath) === legacy.indexPath)
        throw new Error("legacyImport.indexPath must differ from the OODA indexFile");
    db.exec("BEGIN IMMEDIATE");
    try {
        const owner = db.prepare("SELECT value FROM store_config WHERE key = ?").get("ooda-sessions.owner");
        if (owner && owner.value !== agentId)
            throw new Error(`OODA QMD index belongs to ${owner.value}; configure a separate indexFile`);
        db.prepare("INSERT OR IGNORE INTO store_config(key,value) VALUES (?,?)").run("ooda-sessions.owner", agentId);
        const collections = new Map((await store.listCollections()).map(item => [item.name, item]));
        const hasUnregisteredDocuments = db.prepare("SELECT 1 FROM documents WHERE collection = ? LIMIT 1");
        const registered = (name) => {
            const existing = collections.get(name);
            if (!existing && hasUnregisteredDocuments.get(name))
                throw new Error(`OODA QMD collection has documents but no catalog entry: ${name}`);
            return existing;
        };
        const prepareProjected = async (name, includeByDefault) => {
            const existing = registered(name);
            if (existing && (!existing.projected || existing.pwd))
                throw new Error(`OODA QMD projected collection conflict: ${name}`);
            if (!existing)
                await store.addCollection(name, { projected: true, includeByDefault });
        };
        for (const source of sources) {
            if (source.kind === "legacy")
                continue;
            if (source.kind === "sessions") {
                await prepareProjected(source.collection, true);
            }
            else {
                const existing = registered(source.collection);
                if (existing && (existing.projected || resolve(existing.pwd || ".") !== source.root || existing.glob_pattern !== source.pattern)) {
                    throw new Error(`OODA QMD collection conflict: ${source.collection}`);
                }
                if (!existing)
                    await store.addCollection(source.collection, { path: source.root, pattern: source.pattern });
            }
        }
        for (const name of projectedCollections)
            await prepareProjected(name, false);
        if (legacy?.collections.length) {
            db.exec("CREATE TABLE IF NOT EXISTS ooda_legacy_imports (collection TEXT PRIMARY KEY, source TEXT NOT NULL)");
            const receipt = db.prepare("SELECT source FROM ooda_legacy_imports WHERE collection=?");
            const write = db.prepare("INSERT INTO ooda_legacy_imports(collection,source) VALUES (?,?)");
            const pending = legacy.collections.filter(name => {
                const target = `legacy-${name}`;
                const existing = registered(target);
                const prior = receipt.get(target);
                if ((prior && prior.source !== legacy.indexPath) || (existing && (!prior || !existing.projected || existing.pwd))) {
                    throw new Error(`QMD legacy import collection conflict: ${target}`);
                }
                return !prior;
            });
            if (pending.length) {
                const { openReadOnlySnapshot } = await import("@unblocklabs/qmd");
                const snapshot = openReadOnlySnapshot(legacy.indexPath);
                try {
                    const byCollection = new Map();
                    for (const doc of snapshot.listActiveDocuments(pending)) {
                        const rows = byCollection.get(doc.collection);
                        if (rows)
                            rows.push(doc);
                        else
                            byCollection.set(doc.collection, [doc]);
                    }
                    for (const name of pending) {
                        signal.throwIfAborted();
                        const docs = byCollection.get(name) ?? [];
                        // Never stamp a permanent receipt for an empty source collection: let a later start import once populated.
                        if (docs.length === 0)
                            continue;
                        const target = `legacy-${name}`;
                        await store.addCollection(target, { projected: true, includeByDefault: false });
                        await store.syncProjectedCollection(target, (function* () {
                            for (const { path, title, modifiedAt } of docs) {
                                const content = snapshot.getDocumentBody(name, path);
                                if (content === null)
                                    throw new Error(`Legacy document disappeared: ${name}/${path}`);
                                yield { path, title, content, modifiedAt };
                            }
                        })(), { cleanup: false, embed: false, signal });
                        write.run(target, legacy.indexPath);
                    }
                }
                finally {
                    snapshot.close();
                }
            }
        }
        signal.throwIfAborted();
        db.exec("COMMIT");
    }
    catch (error) {
        try {
            db.exec("ROLLBACK");
        }
        catch { /* SQLite may already have rolled back. */ }
        throw error;
    }
}
