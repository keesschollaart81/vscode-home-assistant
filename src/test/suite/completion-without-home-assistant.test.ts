import { strict as assert } from "node:assert";
import { TextDocument } from "vscode-languageserver-textdocument";
import { CompletionItem, CompletionList } from "vscode-languageserver-types";
import { getLanguageService } from "yaml-language-server/out/src/languageservice/yamlLanguageService";
import { HomeAssistantLanguageService } from "../../language-service/src/haLanguageService";
import { SchemaServiceForIncludes } from "../../language-service/src/schemas/schemaService";
import { HomeAssistantConfiguration } from "../../language-service/src/haConfig/haConfig";

// Without a connection to Home Assistant, its lookups reject with undefined (no connection)
// or a numeric error code from home-assistant-js-websocket. Completion let that through and
// the request failed, so nothing was offered, not even the schema's completions.
suite("Completion without Home Assistant", () => {
  const rejections: [string, unknown][] = [
    ["undefined, as without a connection", undefined],
    ["an error code, as when connecting failed", 1],
  ];

  for (const [name, reason] of rejections) {
    test(`still answers when the lookups reject with ${name}`, async () => {
      // The lookups made, so the test knows the rejection was reached
      const called: string[] = [];
      const reject = (lookup: string) => async (): Promise<never> => {
        called.push(lookup);
        throw reason;
      };
      const connection = Object.fromEntries(
        ["Area", "Device", "Domain", "Entity", "Floor", "Label", "Service"].map((name) => [
          `get${name}Completions`,
          reject(`get${name}Completions`),
        ]),
      );
      const fileAccessor = {
        getFileContents: async (): Promise<string> => "",
        getRelativePath: (): string => "",
        getRelativePathAsFileUri: (): string => "",
        getFilesInFolderRelativeFromAsFileUri: async (): Promise<string[]> => [],
      };
      const yamlLanguageService = getLanguageService({
        schemaRequestService: async () => "",
        workspaceContext: null as any,
        telemetry: undefined,
      });
      const languageService = new HomeAssistantLanguageService(
        yamlLanguageService,
        new HomeAssistantConfiguration(fileAccessor as any),
        connection as any,
        [],
        await SchemaServiceForIncludes.create(),
        () => undefined,
        () => undefined,
        { isConfigured: false, autoRenderTemplates: true } as any,
      );

      // The schema's completions, which must still be offered
      const schemaCompletions = CompletionList.create([CompletionItem.create("from the schema")]);
      yamlLanguageService.doComplete = async () => schemaCompletions;

      const lookups: [string, string][] = [
        ["  entity_id: ", "getEntityCompletions"],
        ["  service: ", "getServiceCompletions"],
        ["  area_id: ", "getAreaCompletions"],
      ];
      for (const [line, lookup] of lookups) {
        called.length = 0;
        const text = `- alias: Example\n${line}\n`;
        const document = TextDocument.create("file:///completion.yaml", "yaml", 1, text);
        const result = await languageService.onCompletion(document, {
          line: 1,
          character: line.length,
        });
        assert.deepEqual(called, [lookup], `${line.trim()} looks up ${lookup}`);
        assert.equal(result, schemaCompletions, `${line.trim()} offers the schema's completions`);
      }
    });
  }
});
