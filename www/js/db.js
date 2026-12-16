/* db.js — storage layer with two interchangeable backends:
 *
 *   • Device (Capacitor):  SQLite with FTS5 full-text search. Parsed once,
 *     searched instantly, survives restarts. Handles huge archives.
 *   • Browser preview:     simple in-memory store, so you can open
 *     www/index.html on your laptop and test without Android Studio.
 *     (Data is lost on refresh in this mode — that's expected.)
 *
 * The rest of the app only talks to window.ARDB and never knows which
 * backend is underneath.
 *
 * Interface:
 *   await ARDB.init(onProgress?)               → { native: bool }
 *   await ARDB.importConversations(convs)      → { added }
 *   await ARDB.listConversations()             → [{id, provider, title, updated_at, msg_count, edit_count}]
 *   await ARDB.searchConversations(q, deep)    → same shape + optional .snippet
 *   await ARDB.searchMessages(q, filters)      → [{conversation_id, message_id, title,
 *                                                  provider, role, created_at, snippet, rank}]
 *   await ARDB.getMessages(conversationId)     → normalized messages
 *   await ARDB.clearAll()
 */
window.ARDB = (function () {
    const DB_NAME = 'archive_reader';

    /* ------------------------------------------------------------------ *
     *  SQLite backend (device)                                            *
     * ------------------------------------------------------------------ */
    function sqliteBackend() {
        const plugin = window.Capacitor.Plugins.CapacitorSQLite;
        const db = { database: DB_NAME };

        async function query(statement, values) {
            const r = await plugin.query({ ...db, statement, values: values || [] });
            return r.values || [];
        }

        async function init(onProgress) {
            try {
                await plugin.createConnection({
                    ...db, version: 1, encrypted: false, mode: 'no-encryption', readonly: false
                });
            } catch (err) {
                // Native connections outlive webview reloads (app resume, dev
                // reload); reuse the existing one instead of failing to boot.
                if (!/already exists/i.test(String(err && err.message || err))) throw err;
            }
            await plugin.open(db);
            const hadIndex = (await query(
                "SELECT name FROM sqlite_master WHERE name = 'messages_fts'")).length > 0;
            const messageSchema = `(
                id TEXT, conversation_id TEXT, parent_id TEXT,
                role TEXT, text TEXT, blocks TEXT, attachments TEXT,
                created_at INTEGER, ord INTEGER, selected INTEGER DEFAULT 0,
                PRIMARY KEY (conversation_id, id) )`;
            await plugin.execute({
                ...db, transaction: false, statements: `
                CREATE TABLE IF NOT EXISTS conversations (
                    id TEXT PRIMARY KEY, provider TEXT, title TEXT,
                    created_at INTEGER, updated_at INTEGER,
                    msg_count INTEGER, edit_count INTEGER );
                CREATE TABLE IF NOT EXISTS messages ${messageSchema};
                CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id);
                CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);`
            });
            const columns = await query('PRAGMA table_info(messages)');
            const legacy = !columns.some(column => column.name === 'selected');
            if (legacy || !hadIndex || !(await ftsHasMessageId())) {
                // Leave a durable rebuild marker before changing either table.
                await plugin.execute({ ...db, transaction: false, statements: 'PRAGMA user_version = 0;' });
            }
            if (legacy) {
                await plugin.execute({ ...db, transaction: true, statements: `
                    CREATE TABLE messages_new ${messageSchema};
                    INSERT INTO messages_new
                        (id, conversation_id, parent_id, role, text, blocks, attachments, created_at, ord)
                        SELECT id, conversation_id, parent_id, role, text, blocks, attachments, created_at, ord
                        FROM messages;
                    DROP TABLE messages;
                    ALTER TABLE messages_new RENAME TO messages;
                    CREATE INDEX idx_msg_conv ON messages(conversation_id);` });
            }
            await migrate(onProgress);
        }

        async function getSetting(key) {
            const r = await query('SELECT value FROM settings WHERE key = ?', [key]);
            return r.length ? r[0].value : null;
        }
        async function setSetting(key, value) {
            await plugin.run({ ...db,
                statement: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)',
                values: [key, value] });
        }

        async function userVersion() {
            const r = await query('PRAGMA user_version');
            return (r[0] && (r[0].user_version ?? r[0]['user_version'])) || 0;
        }

        // Create the current-schema FTS table if it is missing. Idempotent, and
        // safe to call after a previously interrupted migration.
        async function ensureFts() {
            await plugin.execute({ ...db, transaction: false, statements:
                'CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts ' +
                'USING fts5(text, conversation_id UNINDEXED, message_id UNINDEXED);' });
        }

        // Does messages_fts already carry the v1 message_id column?
        async function ftsHasMessageId() {
            try { await query('SELECT message_id FROM messages_fts LIMIT 1'); return true; }
            catch (e) { return false; }
        }

        // Schema migrations, keyed off PRAGMA user_version (0 = pre-versioning).
        //
        // v1: messages_fts gained a message_id column so search can point at
        // the exact matching message, not just its conversation. The index is
        // rebuilt from the messages table, which still holds every message's
        // text — fully offline, NOBODY re-imports.
        //
        // Deliberately defensive: the earlier version dropped and recreated the
        // FTS table in ONE batched execute, which on the device left some
        // installs with the table dropped but never recreated ("no such table:
        // messages_fts" on the next import). Now DROP and CREATE are separate
        // calls, and ensureFts() guarantees the table exists whatever state a
        // half-finished migration left behind.
        async function migrate(onProgress) {
            await ensureFts();
            if (await userVersion() >= 1 && await ftsHasMessageId()) return;

            // Old 2-column table → replace with the 3-column one. Separate
            // statements so the DROP (and its FTS5 shadow tables) fully commits
            // before the CREATE runs.
            if (!(await ftsHasMessageId())) {
                await plugin.execute({ ...db, transaction: false,
                    statements: 'DROP TABLE IF EXISTS messages_fts;' });
                await plugin.execute({ ...db, transaction: false, statements:
                    'CREATE VIRTUAL TABLE messages_fts ' +
                    'USING fts5(text, conversation_id UNINDEXED, message_id UNINDEXED);' });
            }

            // Repopulate from messages in server-side windows (no bridge
            // payload; progress-reported). Clear first so a retried migration
            // can't double-index.
            await plugin.run({ ...db, statement: 'DELETE FROM messages_fts', values: [] });
            const total = (await query(
                "SELECT COUNT(*) AS n FROM messages WHERE text != ''"))[0].n || 0;
            for (let off = 0; off < total; off += REINDEX_CHUNK) {
                await plugin.run({
                    ...db,
                    statement: `INSERT INTO messages_fts (text, conversation_id, message_id)
                        SELECT text, conversation_id, id FROM messages
                        WHERE text != '' ORDER BY rowid LIMIT ? OFFSET ?`,
                    values: [REINDEX_CHUNK, off]
                });
                if (onProgress) onProgress(Math.min(off + REINDEX_CHUNK, total), total);
            }
            await plugin.execute({
                ...db, transaction: false, statements: 'PRAGMA user_version = 1;'
            });
        }

        // Keep each bridge payload small: one giant executeSet for a big
        // conversation can OOM the WebView and take the whole app down.
        const CHUNK = 200;
        // Reindex windows are server-side INSERT…SELECT statements (no bound
        // rows crossing the bridge), so they can be much larger than CHUNK.
        const REINDEX_CHUNK = 500;

        async function importConversations(convs, onProgress) {
            let added = 0;
            for (const c of convs) {
                const { editCount } = window.ARTree.buildThread(c.messages);

                const stmts = [
                    { statement: 'DELETE FROM messages WHERE conversation_id = ?',
                      values: [c.id] },
                    { statement: 'DELETE FROM messages_fts WHERE conversation_id = ?',
                      values: [c.id] }
                ];
                for (const m of c.messages) {
                    stmts.push({
                        statement: `INSERT OR REPLACE INTO messages
                            (id, conversation_id, parent_id, role, text, blocks, attachments, created_at, ord, selected)
                            VALUES (?,?,?,?,?,?,?,?,?,?)`,
                        values: [m.id, c.id, m.parent_id, m.role, m.text || '',
                                 m.blocks ? JSON.stringify(m.blocks) : null,
                                 m.attachments ? JSON.stringify(m.attachments) : null,
                                 m.created_at, m.ord, m.selected ? 1 : 0]
                    });
                    if (m.text) {
                        stmts.push({
                            statement: 'INSERT INTO messages_fts (text, conversation_id, message_id) VALUES (?,?,?)',
                            values: [m.text, c.id, m.id]
                        });
                    }
                }
                stmts.push({
                    statement: `INSERT OR REPLACE INTO conversations
                         (id, provider, title, created_at, updated_at, msg_count, edit_count)
                         VALUES (?,?,?,?,?,?,?)`,
                    values: [c.id, c.provider, c.title, c.created_at, c.updated_at,
                             c.messages.length, editCount]
                });

                // Limit bridge payloads while committing the entire replacement together.
                await plugin.beginTransaction(db);
                try {
                    for (let i = 0; i < stmts.length; i += CHUNK) {
                        await plugin.executeSet({
                            ...db, set: stmts.slice(i, i + CHUNK), transaction: false
                        });
                    }
                    await plugin.commitTransaction(db);
                } catch (error) {
                    await plugin.rollbackTransaction(db);
                    throw error;
                }
                added++;
                if (onProgress) onProgress(added, convs.length);
            }
            return { added };
        }

        async function listConversations(filters = {}, title = '') {
            const conditions = [];
            const values = [];
            if (title) {
                conditions.push("c.title LIKE ? ESCAPE '\\'");
                values.push('%' + title.replace(/[\\%_]/g, ch => '\\' + ch) + '%');
            }
            if (filters.provider) {
                conditions.push('c.provider = ?');
                values.push(filters.provider);
            }
            const messageConditions = ['m.conversation_id = c.id'];
            if (filters.sender) {
                messageConditions.push('m.role = ?');
                values.push(filters.sender);
            }
            if (filters.since != null) {
                messageConditions.push('m.created_at >= ?');
                values.push(filters.since);
            }
            if (messageConditions.length > 1) {
                conditions.push('EXISTS (SELECT 1 FROM messages m WHERE ' +
                    messageConditions.join(' AND ') + ')');
            }
            const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
            return query(`SELECT id, provider, title, updated_at, msg_count, edit_count
                FROM conversations c ${where} ORDER BY updated_at DESC`, values);
        }

        // Turn free text into a safe FTS5 prefix query: each word → "word"*
        function ftsQuery(q) {
            return q.trim().split(/\s+/).filter(Boolean)
                .map(t => '"' + t.replace(/"/g, '""') + '"*').join(' AND ');
        }

        async function searchConversations(q, deep) {
            // Escape the escape char itself as well as the LIKE wildcards.
            const like = '%' + q.replace(/[\\%_]/g, ch => '\\' + ch) + '%';
            if (!deep) {
                return query(
                    `SELECT id, provider, title, updated_at, msg_count, edit_count
                     FROM conversations WHERE title LIKE ? ESCAPE '\\'
                     ORDER BY updated_at DESC`, [like]);
            }
            const fq = ftsQuery(q);
            if (!fq) return listConversations();
            // snippet() can't run inside an aggregate query (SQLite rejects
            // FTS aux functions there), so compute per-row snippets in a
            // MATERIALIZED CTE — the keyword stops the flattener from
            // merging it back into the aggregate — then pick each
            // conversation's first match via the min/max bare-column rule.
            // The second branch adds title-only matches; its NOT IN keeps
            // body matches from appearing twice in the result.
            return query(
                `WITH hits AS MATERIALIZED (
                    SELECT conversation_id, rowid AS rid,
                           snippet(messages_fts, 0, char(1), char(2), '…', 12) AS snippet
                    FROM messages_fts WHERE messages_fts MATCH ?)
                 SELECT c.id, c.provider, c.title, c.updated_at, c.msg_count, c.edit_count,
                        snip.snippet AS snippet
                 FROM conversations c
                 JOIN (SELECT conversation_id, snippet, MIN(rid) FROM hits
                       GROUP BY conversation_id) snip
                   ON snip.conversation_id = c.id
                 UNION ALL
                 SELECT id, provider, title, updated_at, msg_count, edit_count, NULL
                 FROM conversations WHERE title LIKE ? ESCAPE '\\'
                   AND id NOT IN (SELECT conversation_id FROM messages_fts
                                  WHERE messages_fts MATCH ?)
                 ORDER BY updated_at DESC`, [fq, like, fq]);
        }

        // Per-message search: one row per matching message (not per
        // conversation), carrying the message_id so the reader can jump to it.
        // filters: { provider?, sender? ('human'|'assistant'), since? (ms) }.
        async function searchMessages(q, filters) {
            filters = filters || {};
            const fq = ftsQuery(q);
            if (!fq) return [];
            // Filters are applied in the OUTER query against the messages /
            // conversations rows, so they compose freely with the FTS match.
            const conds = [];
            const vals = [fq];
            if (filters.provider) { conds.push('c.provider = ?'); vals.push(filters.provider); }
            if (filters.sender)   { conds.push('m.role = ?');     vals.push(filters.sender); }
            if (filters.since != null) { conds.push('m.created_at >= ?'); vals.push(filters.since); }
            const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
            // Same MATERIALIZED trick as searchConversations: snippet() can't
            // run in an aggregate, and rank is only available on the FTS row,
            // so both are captured here before joining out to the real tables.
            return query(
                `WITH hits AS MATERIALIZED (
                    SELECT conversation_id, message_id,
                           snippet(messages_fts, 0, char(1), char(2), '…', 12) AS snippet,
                           rank AS rk
                    FROM messages_fts WHERE messages_fts MATCH ?)
                 SELECT h.conversation_id, h.message_id, c.title, c.provider,
                        m.role, m.created_at, h.snippet, h.rk AS rank
                 FROM hits h
                 JOIN conversations c ON c.id = h.conversation_id
                 JOIN messages m ON m.id = h.message_id AND m.conversation_id = h.conversation_id
                 ${where}
                 ORDER BY c.updated_at DESC, h.conversation_id, h.rk`,
                vals);
        }

        async function getMessages(conversationId) {
            const rows = await query(
                'SELECT * FROM messages WHERE conversation_id = ? ORDER BY ord', [conversationId]);
            return rows.map(r => ({
                ...r,
                blocks: r.blocks ? JSON.parse(r.blocks) : null,
                attachments: r.attachments ? JSON.parse(r.attachments) : null
            }));
        }

        async function clearAll() {
            await plugin.execute({
                ...db, transaction: true,
                statements: 'DELETE FROM messages; DELETE FROM messages_fts; DELETE FROM conversations;'
            });
        }

        return { init, importConversations, listConversations, searchConversations, searchMessages,
                 getMessages, getSetting, setSetting, clearAll, native: true };
    }

    /* ------------------------------------------------------------------ *
     *  In-memory backend (browser preview)                                *
     * ------------------------------------------------------------------ */
    function memoryBackend() {
        let convs = new Map();     // id → conv meta
        let msgs = new Map();      // conv id → messages
        let haystack = new Map();  // conv id → lowercased all-text
        let settings = new Map();  // key → value (lost on refresh, like the rest)

        async function init(onProgress) {}
        async function getSetting(key) { return settings.has(key) ? settings.get(key) : null; }
        async function setSetting(key, value) { settings.set(key, value); }

        const S = String.fromCharCode(1), E = String.fromCharCode(2);
        // Highlight the first term with the same / sentinels the
        // FTS backend emits, so the UI's snippet renderer is backend-agnostic.
        function memSnippet(text, term) {
            const idx = text.toLowerCase().indexOf(term);
            if (idx < 0) return text.slice(0, 80);
            const start = Math.max(0, idx - 30);
            const end = Math.min(text.length, idx + term.length + 50);
            return (start > 0 ? '…' : '') +
                text.slice(start, idx) + S + text.slice(idx, idx + term.length) + E +
                text.slice(idx + term.length, end) + (end < text.length ? '…' : '');
        }

        async function importConversations(list, onProgress) {
            let added = 0;
            for (const c of list) {
                const { editCount } = window.ARTree.buildThread(c.messages);
                convs.set(c.id, {
                    id: c.id, provider: c.provider, title: c.title,
                    updated_at: c.updated_at, msg_count: c.messages.length,
                    edit_count: editCount
                });
                msgs.set(c.id, c.messages);
                haystack.set(c.id,
                    (c.title + ' ' + c.messages.map(m => m.text || '').join(' ')).toLowerCase());
                added++;
                if (onProgress) onProgress(added, list.length);
            }
            return { added: list.length };
        }

        async function listConversations(filters = {}, title = '') {
            const needle = title.toLowerCase();
            return [...convs.values()].filter(c => {
                if (filters.provider && c.provider !== filters.provider) return false;
                if (needle && !c.title.toLowerCase().includes(needle)) return false;
                if (!filters.sender && filters.since == null) return true;
                return msgs.get(c.id).some(m =>
                    (!filters.sender || m.role === filters.sender) &&
                    (filters.since == null || (m.created_at != null && m.created_at >= filters.since)));
            }).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
        }

        async function searchConversations(q, deep) {
            const needle = q.toLowerCase();
            return (await listConversations()).filter(c =>
                deep ? haystack.get(c.id).includes(needle)
                     : c.title.toLowerCase().includes(needle));
        }

        // Mirror the FTS searchMessages: one row per matching message, with
        // prefix-AND term semantics and the same filter set.
        async function searchMessages(q, filters) {
            filters = filters || {};
            const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
            if (!terms.length) return [];
            const out = [];
            for (const c of await listConversations()) { // already updated_at desc
                if (filters.provider && c.provider !== filters.provider) continue;
                for (const m of (msgs.get(c.id) || [])) {
                    const text = m.text || '';
                    if (!text) continue;
                    if (filters.sender && m.role !== filters.sender) continue;
                    if (filters.since != null &&
                        !(m.created_at != null && m.created_at >= filters.since)) continue;
                    const low = text.toLowerCase();
                    if (!terms.every(t => low.includes(t))) continue;
                    out.push({
                        conversation_id: c.id, message_id: m.id, title: c.title,
                        provider: c.provider, role: m.role, created_at: m.created_at,
                        snippet: memSnippet(text, terms[0]), rank: -1
                    });
                }
            }
            return out;
        }

        async function getMessages(id) { return msgs.get(id) || []; }
        async function clearAll() { convs.clear(); msgs.clear(); haystack.clear(); }

        return { init, importConversations, listConversations, searchConversations, searchMessages,
                 getMessages, getSetting, setSetting, clearAll, native: false };
    }

    /* ------------------------------------------------------------------ */
    let backend = null;

    async function init(onProgress) {
        const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform &&
                            window.Capacitor.isNativePlatform() &&
                            window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorSQLite);
        backend = isNative ? sqliteBackend() : memoryBackend();
        await backend.init(onProgress);
        return { native: backend.native };
    }

    // The native bridge shares a connection. Keep other operations outside
    // an import transaction, including reads and theme writes.
    let pending = Promise.resolve();
    const call = name => (...args) => {
        const result = pending.then(() => backend[name](...args));
        pending = result.catch(() => {});
        return result;
    };
    return {
        init,
        importConversations: call('importConversations'),
        listConversations: call('listConversations'),
        searchConversations: call('searchConversations'),
        searchMessages: call('searchMessages'),
        getMessages: call('getMessages'),
        getSetting: call('getSetting'),
        setSetting: call('setSetting'),
        clearAll: call('clearAll'),
        isNative: () => backend && backend.native
    };
})();
