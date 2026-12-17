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

/** The names in a template's expressions, without attributes, arguments' names and its own variables */
function namesInTemplate(template: string): Set<string> {
  const names = new Set<string>();
  const own = new Set<string>();
  const withoutComments = template.replace(/\{#.*?#\}/gs, "");
  for (const [, expression, statement] of withoutComments.matchAll(/\{\{(.*?)\}\}|\{%(.*?)%\}/gs)) {
    const code = (expression ?? statement).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gs, "\"\"");
    const ownNames = statement === undefined ? null : /^[-+]?\s*(?:set|for)\s+([\w\s,]+?)\s*(?:=|\bin\b|$)/.exec(code);
    for (const name of ownNames?.[1].match(/[A-Za-z_]\w*/g) ?? []) {
      own.add(name);
    }
    // Not after a dot (an attribute) or inside a word, and not before a single = (an argument)
    for (const [name] of code.matchAll(/(?<![\w.])[A-Za-z_]\w*(?!\w|\s*=(?!=))/g)) {
      names.add(name);
    }
  }
  return new Set([...names].filter((name) => !own.has(name)));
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
