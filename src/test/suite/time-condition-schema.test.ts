import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getLanguageService } from "yaml-language-server";
import { diagnosticText } from "./diagnosticHelpers";

// A time condition's before and after, and a Times of the Day sensor's, take a time as
// cv.time accepts it: HH:MM or HH:MM:SS. The Time type required the seconds, so "08:00" was
// reported.
suite("Time condition schema", () => {
  const schemaFolder = resolve(__dirname, "../../../src/language-service/src/schemas/json");

  let version = 0;
  async function diagnostics(name: string, text: string): Promise<string[]> {
    const schemaUri = `http://schemas.home-assistant.io/integration-${name}`;
    const service = getLanguageService({
      schemaRequestService: async () =>
        readFileSync(resolve(schemaFolder, `integration-${name}.json`), "utf8"),
      workspaceContext: { resolveRelativePath: (relativePath) => relativePath },
    });
    service.configure({ validate: true, schemas: [{ uri: schemaUri, fileMatch: ["*.yaml"] }] });
    const document = TextDocument.create(`file:///${name}-${++version}.yaml`, "yaml", 1, text);
    return (await service.doValidation(document, false)).map(diagnosticText);
  }

  const condition = (key: string, value: string): string =>
    [
      "- alias: Example",
      "  triggers: []",
      "  conditions:",
      "    - condition: time",
      `      ${key}: ${value}`,
      "  actions: []",
      "",
    ].join("\n");

  const tod = (key: string, value: string): string =>
    [
      "- platform: tod",
      "  name: Example",
      `  ${key}: ${value}`,
      `  ${key === "before" ? "after" : "before"}: "22:00"`,
      "",
    ].join("\n");

  const valid: [string, string][] = [
    ["HH:MM", "\"08:00\""],
    ["HH:MM:SS", "\"08:00:30\""],
    ["a one-digit hour", "\"8:00\""],
    ["an input_datetime entity", "input_datetime.wake_up"],
    ["a sensor entity", "sensor.phone_next_alarm"],
  ];
  for (const key of ["before", "after"]) {
    for (const [name, value] of valid) {
      test(`a time condition's ${key} accepts ${name}`, async () => {
        assert.deepEqual(await diagnostics("automation", condition(key, value)), []);
      });
    }
    test(`a time condition's ${key} rejects an invalid time`, async () => {
      assert.notDeepEqual(await diagnostics("automation", condition(key, "\"25:00\"")), []);
    });

    for (const value of ["\"08:00\"", "\"08:00:30\"", "sunset", "sunrise"]) {
      test(`a tod sensor's ${key} accepts ${value}`, async () => {
        assert.deepEqual(await diagnostics("binary_sensor", tod(key, value)), []);
      });
    }
    test(`a tod sensor's ${key} rejects an invalid time`, async () => {
      assert.notDeepEqual(await diagnostics("binary_sensor", tod(key, "\"25:00\"")), []);
    });
  }
});
