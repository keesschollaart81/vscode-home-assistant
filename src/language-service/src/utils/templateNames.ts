import { isMap, isScalar, parseAllDocuments, visit } from "yaml";

// Names Home Assistant gives templates itself, depending on where the template is
const RUNTIME_NAMES = ["trigger", "this", "wait", "repeat", "value", "value_json"];
// Keys whose own keys are names that templates can use: variables, and a script's fields
const NAME_MAP_KEYS = new Set(["variables", "trigger_variables", "fields"]);

/**
 * The names a template uses that only have a value while the automation or script runs: the
 * ones Home Assistant gives it (trigger, repeat ...), and the variables, script fields and
 * response variables the document defines. Rendered on its own, the template doesn't have them.
 */
export function runtimeNamesInTemplate(template: string, documentText: string): string[] {
  const used = namesInTemplate(template);
  const runtime = new Set([...RUNTIME_NAMES, ...namesInDocument(documentText)]);
  return [...used].filter((name) => runtime.has(name));
}

/**
 * The names a template reads from outside it. Goes through its tags in order, with the names
 * that set, for, macro, with and import define, so `{% set x = x.id %}` still reads the outer x.
 */
function namesInTemplate(template: string): Set<string> {
  const names = new Set<string>();
  // The template's own names: one set for each block they're limited to, innermost last
  const scopes: Set<string>[] = [new Set()];
  // The names of {% set name %}...{% endset %} blocks, defined once the block ends
  const openSets: string[][] = [];

  const read = (code: string, own: readonly string[] = []) => {
    // Not after a dot (an attribute) or inside a word, not after | or is (a filter or a test),
    // and not before a single = (an argument)
    for (const [name] of code.matchAll(
      /(?<![\w.])(?<!\|\s*)(?<!\bis\s+(?:not\s+)?)[A-Za-z_]\w*(?!\w|\s*=(?!=))/g,
    )) {
      if (!own.includes(name) && !scopes.some((scope) => scope.has(name))) {
        names.add(name);
      }
    }
  };
  const define = (defined: readonly string[]) => defined.forEach((name) => scopes.at(-1)?.add(name));
  const identifiers = (code: string): string[] => code.match(/[A-Za-z_]\w*/g) ?? [];

  const withoutComments = template.replace(/\{#.*?#\}/gs, "");
  for (const [, expression, tag] of withoutComments.matchAll(/\{\{(.*?)\}\}|\{%[-+]?(.*?)[-+]?%\}/gs)) {
    const code = (expression ?? tag).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gs, "\"\"");
    const [, keyword = "", rest = ""] =
      tag === undefined ? [] : /^\s*([a-z]+)\b\s*(.*?)\s*$/s.exec(code) ?? [];

    if (keyword === "set") {
      const [, targets, value] = /^([^=]+?)\s*=(.*)$/s.exec(rest) ?? [];
      if (targets === undefined) {
        openSets.push(identifiers(rest).slice(0, 1));
      } else {
        read(value);
        if (targets.includes(".")) {
          read(targets); // An attribute of a namespace
        } else {
          define(identifiers(targets));
        }
      }
    } else if (keyword === "endset") {
      define(openSets.pop() ?? []);
    } else if (keyword === "for") {
      const [, targets = "", iterated = ""] = /^(.*?)\bin\b(.*)$/s.exec(rest) ?? [];
      const own = [...identifiers(targets), "loop"];
      // The loop's own filter (for x in y if x) can use its names, what it loops over can't
      const [, list, filter] = /^(.*?)\bif\b((?:(?!\belse\b).)*)$/s.exec(iterated) ?? [undefined, iterated, ""];
      read(list);
      read(filter, own);
      scopes.push(new Set(own));
    } else if (keyword === "macro") {
      const [, name = "", parameters = ""] = /^(\w+)\s*\((.*)\)$/s.exec(rest) ?? [];
      define([name]);
      const own = parameters.split(",").flatMap((parameter) => identifiers(parameter).slice(0, 1));
      read(parameters, own);
      scopes.push(new Set(own));
    } else if (keyword === "with") {
      read(rest);
      scopes.push(new Set([...rest.matchAll(/([A-Za-z_]\w*)\s*=(?!=)/g)].map(([, name]) => name)));
    } else if (["endfor", "endmacro", "endwith"].includes(keyword)) {
      if (scopes.length > 1) {
        scopes.pop();
      }
    } else if (keyword === "import" || keyword === "from") {
      define(identifiers(rest.replace(/^.*?\b(?:import|as)\b/s, "")));
    } else {
      read(code);
    }
  }
  return names;
}

/** The names a YAML text defines for its templates */
function namesInDocument(text: string): Set<string> {
  const names = new Set<string>();
  for (const document of parseAllDocuments(text, { uniqueKeys: false })) {
    if (!("contents" in document)) {
      continue;
    }
    visit(document, {
      Pair(_, pair) {
        if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
          return;
        }
        if (NAME_MAP_KEYS.has(pair.key.value) && isMap(pair.value)) {
          for (const { key } of pair.value.items) {
            if (isScalar(key) && typeof key.value === "string") {
              names.add(key.value);
            }
          }
        } else if (
          pair.key.value === "response_variable" &&
          isScalar(pair.value) &&
          typeof pair.value.value === "string"
        ) {
          names.add(pair.value.value);
        }
      },
    });
  }
  return names;
}
