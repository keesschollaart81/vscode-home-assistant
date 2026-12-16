import { strict as assert } from "node:assert";
import * as vscode from "vscode";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getLanguageService } from "yaml-language-server/out/src/languageservice/yamlLanguageService";
import { Includetype } from "../../language-service/src/haConfig/dto";

// Red Hat's YAML extension also checks the syntax of Home Assistant files, and reports each tag
// that isn't in its yaml.customTags setting: "Unresolved tag: !input" in every blueprint. The
// setting's own default is empty, so package.json gives it Home Assistant's tags.
suite("Home Assistant's tags for Red Hat's YAML extension", () => {
  const tags = [
    ...Object.keys(Includetype)
      .filter((item) => Number.isNaN(Number(item)))
      .map((item) => `!${item}`),
    "!env_var",
    "!input",
    "!secret",
  ];

  const defaultTags = (): string[] =>
    vscode.extensions.getExtension("blown.vscode-ha-config")?.packageJSON.contributes
      .configurationDefaults["yaml.customTags"];

  const unresolvedTags = async (path: string, customTags: string[]): Promise<string[]> => {
    const service = getLanguageService({
      schemaRequestService: async () => "{}",
      workspaceContext: { resolveRelativePath: (relativePath: string) => relativePath },
      telemetry: undefined,
    } as any);
    service.configure({ validate: true, customTags, schemas: [] });
    const text = tags.map((tag, index) => `key${index}: ${tag} value\n`).join("");
    // A path for each call: the language server caches parsed documents by URI and version
    const uri = vscode.Uri.file(path).toString();
    const diagnostics = await service.doValidation(TextDocument.create(uri, "yaml", 1, text), false);
    return diagnostics.map((d) => (typeof d.message === "string" ? d.message : d.message.value));
  };

  test("the default covers the tags this extension accepts", () => {
    assert.deepEqual([...defaultTags()].sort(), tags.map((tag) => `${tag} scalar`).sort());
  });

  test("Red Hat's language server accepts the tags with the default, not without", async () => {
    const without = await unresolvedTags("/config/tags/without.yaml", []);
    assert.ok(without.includes("Unresolved tag: !input"), without.join("\n"));
    assert.deepEqual(await unresolvedTags("/config/tags/with.yaml", defaultTags()), []);
  });
});
