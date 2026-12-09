/**
 * Build a `GroupNode` (tree) from the members of a group / ungroup event.
 * Used by `elementChangeOps.ts`.
 *
 * The flat representation Excalidraw uses (`groupIds: string[]` on
 * each element, innermost-first) is easy to detect changes on but
 * loses the nested structure that's needed to correctly redo an
 * ungroup. Building a tree at detection time freezes the structure
 * so it can be replayed.
 */

import type { GroupChild, GroupNode } from "./types";

interface EntryPath {
  elementId: string;
  /**
   * The element's `groupIds` from index 0 (innermost) up to but not
   * including the group being analysed. The OUTERMOST entry in this
   * array (i.e. the highest-index one) is the immediate sub-group of
   * the group being analysed that contains this element. An empty
   * array means the element is a direct child.
   */
  pathInside: string[];
}

/**
 * Recursive builder. `entries` are the elements being placed inside
 * `gid`, with their paths-inside-gid already computed. The outermost
 * entry of each path tells us the immediate sub-group of `gid` that
 * contains the element; we bucket by that, recurse for each bucket,
 * and emit element-children for entries with empty paths.
 */
const buildGroupNode = (gid: string, entries: EntryPath[]): GroupNode => {
  const directElements: string[] = [];
  const subgroupBuckets = new Map<string, EntryPath[]>();

  for (const entry of entries) {
    if (entry.pathInside.length === 0) {
      directElements.push(entry.elementId);
      continue;
    }
    // pathInside is innermost-first; the OUTERMOST entry (highest
    // index) is the direct sub-group of `gid` that contains the
    // element. Strip it for the recursive call.
    const directChildGid = entry.pathInside[entry.pathInside.length - 1];
    let bucket = subgroupBuckets.get(directChildGid);
    if (!bucket) {
      bucket = [];
      subgroupBuckets.set(directChildGid, bucket);
    }
    bucket.push({
      elementId: entry.elementId,
      pathInside: entry.pathInside.slice(0, -1),
    });
  }

  const children: GroupChild[] = [];
  for (const elementId of directElements) {
    children.push({ kind: "element", elementId });
  }
  for (const [subGid, subEntries] of subgroupBuckets) {
    children.push({ kind: "group", node: buildGroupNode(subGid, subEntries) });
  }

  return { id: gid, children };
};

/** An element in a group, with its `groupIds` on the side of the event
 * that has the group: after a `group`, before an `ungroup`. */
export interface GroupMember {
  id: string;
  groupIds: readonly string[];
}

/** The `GroupNode` for group `gid` with these members. */
export const groupNodeOf = (
  gid: string,
  members: readonly GroupMember[],
): GroupNode =>
  buildGroupNode(
    gid,
    members.map(({ id, groupIds }) => {
      const idx = groupIds.indexOf(gid);
      return {
        elementId: id,
        // Everything inner to `gid` is the path-inside-gid.
        pathInside: groupIds.slice(0, idx === -1 ? 0 : idx) as string[],
      };
    }),
  );

/**
 * The group immediately outside `gid` in its members' `groupIds`, or null
 * if `gid` is outermost. All members should have the same parent (a group
 * occupies one place in the tree); we trust the first member.
 */
export const parentGroupOf = (
  gid: string,
  members: readonly GroupMember[],
): string | null => {
  const groupIds = members[0]?.groupIds ?? [];
  const idx = groupIds.indexOf(gid);
  return idx < 0 || idx + 1 >= groupIds.length ? null : groupIds[idx + 1];
};
