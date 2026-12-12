import {
  Document,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  Node,
  parseAllDocuments,
  YAMLMap,
} from "yaml";

/** The kinds of block Home Assistant's validate_config command checks */
export type ConfigBlockKind = "triggers" | "conditions" | "actions";

/** One block of an automation or script, as written in the document */
export interface ConfigBlock {
  kind: ConfigBlockKind;
  /** The key the block is under in the document (trigger, triggers, sequence ...) */
  key: string;
  /** Offsets of that key in the text */
  keyStart: number;
  keyEnd: number;
  /** The block's YAML node, to find the place of an error's path */
  node: Node;
  /** The block as plain data, to send to Home Assistant */
  value: unknown;
}

/** The blocks of one automation, script or trigger-based template entity */
export interface ConfigBlockGroup {
  blocks: ConfigBlock[];
}

// The keys each kind of block can be under: the plural keys, the singular keys Home Assistant
// still accepts, and a script's sequence
const BLOCK_KEYS: Record<string, ConfigBlockKind> = {
  triggers: "triggers",
  trigger: "triggers",
  conditions: "conditions",
  condition: "conditions",
  actions: "actions",
  action: "actions",
};

/**
 * Finds the automations, scripts and trigger-based template entities in a YAML text, with
 * their triggers, conditions and actions, so Home Assistant can check them. Found by their
 * shape, wherever they are: a map with triggers (a list of items with a trigger or platform
 * key), or a map with a sequence (a script). Nothing inside one is looked at again, so a
 * nested sequence (choose, repeat ...) is checked as part of its automation or script.
 *
 * Left out: blueprints (their !input values are only known when they're used), blocks with a
 * custom tag in them (!secret, !include, !env_var ...: the value isn't known here), and blocks
 * that are empty.
 */
export function findConfigBlocks(text: string): ConfigBlockGroup[] {
  const groups: ConfigBlockGroup[] = [];

  for (const document of parseAllDocuments(text, { uniqueKeys: false, merge: true, version: "1.1" })) {
    if (!("contents" in document) || !document.contents) {
      continue;
    }
    const contents = document.contents;
    if (isMap(contents) && contents.has("blueprint")) {
      continue;
    }
    walk(contents, document, groups);
  }

  return groups;
}

function walk(node: unknown, document: Document, groups: ConfigBlockGroup[]): void {
  if (isMap(node)) {
    const group = blockGroup(node, document);
    if (group) {
      if (group.blocks.length > 0) {
        groups.push(group);
      }
      return;
    }
    for (const pair of node.items) {
      walk(pair.value, document, groups);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      walk(item, document, groups);
    }
  }
}

/** The blocks of node, when it's an automation, a script or a trigger-based template entity */
function blockGroup(node: YAMLMap, document: Document): ConfigBlockGroup | undefined {
  const keys = new Map<string, { key: Node; value: unknown }>();
  for (const pair of node.items) {
    if (isScalar(pair.key) && typeof pair.key.value === "string") {
      keys.set(pair.key.value, { key: pair.key, value: pair.value });
    }
  }

  const triggers = keys.get("triggers") ?? keys.get("trigger");
  const sequence = keys.get("sequence");
  // Triggers with a tag (trigger: !include triggers.yaml) can't be looked at, but still make
  // an automation: only that block is left out below, its conditions and actions are checked
  const isAutomation =
    triggers !== undefined &&
    (looksLikeTriggers(triggers.value, document) || hasCustomTag(triggers.value, document));
  // A step's sequence (- sequence: [...]) is only ever inside an automation or script, which
  // is found first, so a map with a sequence list here is a script
  const isScript = !isAutomation && sequence !== undefined && isSeq(sequence.value);
  if (!isAutomation && !isScript) {
    return undefined;
  }

  const blocks: ConfigBlock[] = [];
  const seen = new Set<ConfigBlockKind>();
  const entries: [string, ConfigBlockKind][] = isAutomation
    ? Object.entries(BLOCK_KEYS)
    : [["sequence", "actions"]];
  for (const [name, kind] of entries) {
    const entry = keys.get(name);
    if (!entry || seen.has(kind)) {
      continue;
    }
    seen.add(kind);
    const { key, value } = entry;
    if (!isNode(value) || !key.range || isEmpty(value) || hasCustomTag(value, document)) {
      continue;
    }
    blocks.push({
      kind,
      key: name,
      keyStart: key.range[0],
      keyEnd: key.range[1],
      node: value,
      value: value.toJS(document),
    });
  }
  return { blocks };
}

/** Whether value is a trigger, or a list of them: a map with a trigger or platform key */
function looksLikeTriggers(value: unknown, document: Document): boolean {
  const resolved = resolveAlias(value, document);
  const first = resolveAlias(isSeq(resolved) ? resolved.items[0] : resolved, document);
  return isMap(first) && (first.has("trigger") || first.has("platform"));
}

/** The node an alias (*name) points at, or node itself */
function resolveAlias(node: unknown, document: Document): unknown {
  return isAlias(node) ? node.resolve(document) : node;
}

function isEmpty(node: Node): boolean {
  return (isScalar(node) && (node.value === null || node.value === "")) ||
    ((isSeq(node) || isMap(node)) && node.items.length === 0);
}

/**
 * Whether node or anything in it has a custom tag (!secret ...), not a standard one (!!str).
 * Aliases (*name) are followed, since toJS puts in the value they point at: an alias to
 * `!secret door` would otherwise be sent as the text "door". Each node is looked at once, so
 * an alias that contains itself ends.
 */
function hasCustomTag(node: unknown, document: Document, visited = new Set<unknown>()): boolean {
  if (visited.has(node)) {
    return false;
  }
  visited.add(node);
  if (isPair(node)) {
    return hasCustomTag(node.key, document, visited) || hasCustomTag(node.value, document, visited);
  }
  if (isAlias(node)) {
    return hasCustomTag(node.resolve(document), document, visited);
  }
  if (!isNode(node)) {
    return false;
  }
  if (node.tag !== undefined && node.tag.startsWith("!") && !node.tag.startsWith("!!")) {
    return true;
  }
  if (isSeq(node) || isMap(node)) {
    return (node.items as unknown[]).some((item) => hasCustomTag(item, document, visited));
  }
  return false;
}

/**
 * The offsets to show an error at, for its path inside a block (as Home Assistant returns it:
 * keys and list indexes). The path is followed as far as it exists in the document. A scalar
 * is shown whole, a map or list by the key it's under (or its first line, for a list item).
 * A path that goes further than the document, such as a required key that's missing, is
 * shown at the last part that exists, and the rest of the path is returned as missing. An
 * empty path is the block's key. With atKey (an error about the key itself, such as one that
 * isn't allowed), a key is shown, not its value.
 */
export function locateError(
  text: string,
  block: ConfigBlock,
  path: readonly (string | number)[],
  options: { atKey?: boolean } = {},
): { start: number; end: number; missing: (string | number)[] } {
  const place = locate(text, block, path, options.atKey ?? false);
  return { ...place.range, missing: path.slice(place.found) };
}

/** The place of path, and how many of its parts were found in the document */
function locate(
  text: string,
  block: ConfigBlock,
  path: readonly (string | number)[],
  atKey: boolean,
): { range: { start: number; end: number }; found: number } {
  let node: unknown = block.node;
  let keyRange: [number, number] | undefined = [block.keyStart, block.keyEnd];

  let found = 0;
  for (; found < path.length; found++) {
    const segment = path[found];
    if (isSeq(node) && typeof segment === "number" && isNode(node.items[segment])) {
      node = node.items[segment];
      keyRange = undefined;
    } else if (isMap(node) && typeof segment === "string") {
      const pair = node.items.find((item) => isScalar(item.key) && item.key.value === segment);
      if (!pair) {
        break;
      }
      // A key with no value (entity_id:) is shown by its key
      node = pair.value ?? pair.key;
      keyRange = isScalar(pair.key) && pair.key.range
        ? [pair.key.range[0], pair.key.range[1]]
        : undefined;
    } else if (!isSeq(node) && segment === 0) {
      // Home Assistant turns a single item into a list of one, so item 0 is the item itself
      continue;
    } else {
      break;
    }
  }

  if (isScalar(node) && node.range && !(atKey && keyRange)) {
    return { range: { start: node.range[0], end: node.range[1] }, found };
  }
  if (keyRange) {
    return { range: { start: keyRange[0], end: keyRange[1] }, found };
  }
  if (isNode(node) && node.range) {
    // A list item that's a map or list: its first line
    const start = node.range[0];
    const lineEnd = text.indexOf("\n", start);
    const end = lineEnd === -1 ? node.range[1] : Math.min(lineEnd, node.range[1]);
    return { range: { start, end: text.slice(start, end).trimEnd().length + start }, found };
  }
  return { range: { start: block.keyStart, end: block.keyEnd }, found };
}

/**
 * A path as text, for a message: keys joined with dots, list indexes in brackets, such as
 * data.message or sequence[2].action
 */
export function formatPath(path: readonly (string | number)[]): string {
  return path
    .map((segment, i) =>
      typeof segment === "number" ? `[${segment}]` : i === 0 ? segment : `.${segment}`,
    )
    .join("");
}
