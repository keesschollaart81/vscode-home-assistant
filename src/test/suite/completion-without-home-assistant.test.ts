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
      const reject = async (): Promise<never> => {
        throw reason;
      };
      const connection = {
        getAreaCompletions: reject,
        getDeviceCompletions: reject,
        getDomainCompletions: reject,
        getEntityCompletions: reject,
        getFloorCompletions: reject,
        getLabelCompletions: reject,
        getServiceCompletions: reject,
      };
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

      for (const line of ["  entity_id: ", "  service: ", "  area_id: "]) {
        const text = `- alias: Example\n${line}\n`;
        const document = TextDocument.create("file:///completion.yaml", "yaml", 1, text);
        const result = await languageService.onCompletion(document, {
          line: 1,
          character: line.length,
        });
        assert.equal(result, schemaCompletions, `${line.trim()} offers the schema's completions`);
      }
    });
  }
});
