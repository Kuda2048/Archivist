/* tree.js — provider-agnostic conversation-tree reconstruction.
 *
 * Works on NORMALIZED messages: { id, parent_id, role, text, blocks?,
 * attachments?, created_at (ms or null), ord (import order) }.
 *
 * Both Claude and ChatGPT store every version of an edited message; the
 * old and new versions share a parent. We rebuild the tree, follow the
 * selected child (or newest by default) at each step to get the current conversation, and collect
 * older siblings (with their whole abandoned branches) as "past edits".
 */
window.ARTree = (function () {

    // Order siblings by timestamp when both sides have one, otherwise by
    // import order. Never compare a timestamp against an ord: they live on
    // different scales, and mixing them would make every timestamp-less
    // message sort as oldest regardless of its actual position.
    function cmpMsg(a, b) {
        if (!!a.selected !== !!b.selected) return a.selected ? 1 : -1;
        if (a.created_at != null && b.created_at != null && a.created_at !== b.created_at)
            return a.created_at - b.created_at;
        return (a.ord || 0) - (b.ord || 0);
    }

    /**
     * @param {Array} messages normalized messages of ONE conversation
     * @returns {{ mainNodes: Array<{msg, pastEdits: Array<Array>}>, editCount: number }}
     */
    function buildThread(messages) {
        const byId = new Map();
        messages.forEach(m => byId.set(m.id, m));

        const children = new Map();
        messages.forEach(m => {
            let p = m.parent_id;
            if (!p || !byId.has(p)) p = '__ROOT__';
            if (!children.has(p)) children.set(p, []);
            children.get(p).push(m);
        });
        children.forEach(arr => arr.sort(cmpMsg));

        const mainNodes = [];
        const visited = new Set(); // guards against parent cycles in bad data
        let siblings = children.get('__ROOT__') || [];
        while (siblings.length) {
            const current = siblings[siblings.length - 1];
            if (visited.has(current.id)) break;
            visited.add(current.id);
            const older = siblings.slice(0, -1).map(m => collectBranch(m, children, visited));
            mainNodes.push({ msg: current, pastEdits: older });
            siblings = children.get(current.id) || [];
        }

        // Safety net: if the walk found nothing, render linearly.
        if (!mainNodes.length) {
            messages.slice().sort(cmpMsg)
                .forEach(m => mainNodes.push({ msg: m, pastEdits: [] }));
        }

        let editCount = 0;
        for (const group of children.values()) editCount += group.length - 1;
        return { mainNodes, editCount };
    }

    // Keep every fork inside an older version, even for very deep trees.
    function collectBranch(msg, children, visited) {
        const branch = [];
        const stack = [msg];
        while (stack.length) {
            const current = stack.pop();
            if (visited.has(current.id)) continue;
            visited.add(current.id);
            branch.push(current);
            const descendants = children.get(current.id) || [];
            for (let i = descendants.length - 1; i >= 0; i--) {
                const child = descendants[i];
                stack.push(descendants.length === 1 ? child : {
                    ...child, fork: { version: i + 1, total: descendants.length, parent: branch.length }
                });
            }
        }
        return branch;
    }

    return { buildThread };
})();
