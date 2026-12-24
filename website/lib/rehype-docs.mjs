/**
 * Small build-time pass over a docs page, run after rehype-slug:
 * - adds `<DocsToc items='[…]' />` under the h1, so the contents list is in the static HTML;
 * - labels table cells with their column and gives tables explicit roles, so they can be laid out
 *   as blocks on a phone and still be read as tables.
 */

/**
 * @typedef {{ type: string, name?: string, tagName?: string, value?: string,
 *   properties?: Record<string, unknown>, attributes?: unknown[], children?: Node[] }} Node
 */

/** @param {Node} node @returns {string} */
function text(node) {
  return node.value ?? (node.children ?? []).map(text).join('');
}

/** @param {Node} node @param {string} tag @returns {Node[]} */
function all(node, tag) {
  /** @type {Node[]} */
  const found = [];
  for (const child of node.children ?? []) {
    if (child.tagName === tag) found.push(child);
    found.push(...all(child, tag));
  }
  return found;
}

/** @param {Node} node @param {string} role */
function setRole(node, role) {
  node.properties = { ...node.properties, role };
}

// The types are in the JSDoc: the MDX loader imports this file as it is, without a build.
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/** @returns {(tree: Node) => void} */
export default function rehypeDocs() {
  return (tree) => {
    for (const table of all(tree, 'table')) {
      const labels = all(table, 'th').map((cell) => text(cell).trim());
      setRole(table, 'table');
      for (const group of [...all(table, 'thead'), ...all(table, 'tbody')]) {
        setRole(group, 'rowgroup');
      }
      for (const cell of all(table, 'th')) setRole(cell, 'columnheader');
      for (const row of all(table, 'tr')) {
        setRole(row, 'row');
        all(row, 'td').forEach((cell, index) => {
          setRole(cell, 'cell');
          cell.properties = { ...cell.properties, dataLabel: labels[index] ?? '' };
        });
      }
    }

    const children = tree.children ?? [];
    const items = children
      .filter((node) => node.tagName === 'h2' || node.tagName === 'h3')
      .map((node) => ({
        id: String(node.properties?.id),
        title: text(node).trim(),
        level: node.tagName === 'h2' ? 2 : 3,
      }));
    const top = children.findIndex((node) => node.tagName === 'h1');
    if (items.length < 2 || top < 0) return;
    children.splice(top + 1, 0, {
      type: 'mdxJsxFlowElement',
      name: 'DocsToc',
      attributes: [{ type: 'mdxJsxAttribute', name: 'items', value: JSON.stringify(items) }],
      children: [],
    });
  };
}
