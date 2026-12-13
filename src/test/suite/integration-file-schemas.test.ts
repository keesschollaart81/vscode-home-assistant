import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getLanguageService } from "yaml-language-server";
import { diagnosticText } from "./diagnosticHelpers";

// Each integration's schema is generated from the type named in mappings.json. When files
// imported by the integration declared a type with the same name, that one was used: sensor,
// binary_sensor, light and others got the automation schema, so every valid file included
// for them was reported (upstream issue #4071)
suite("Integration file schemas", () => {
  const schemaFolder = resolve(__dirname, "../../../src/language-service/src/schemas/json");
  const schemaText = (name: string): string =>
    readFileSync(resolve(schemaFolder, `integration-${name}.json`), "utf8");

  let version = 0;
  async function diagnostics(name: string, text: string): Promise<string[]> {
    const schemaUri = `http://schemas.home-assistant.io/integration-${name}`;
    const service = getLanguageService({
      schemaRequestService: async () => schemaText(name),
      workspaceContext: { resolveRelativePath: (relativePath) => relativePath },
    });
    service.configure({ validate: true, schemas: [{ uri: schemaUri, fileMatch: ["*.yaml"] }] });
    const document = TextDocument.create(`file:///${name}-${++version}.yaml`, "yaml", 1, text);
    return (await service.doValidation(document, false)).map(diagnosticText);
  }

  const platformIntegrations = [
    "alarm_control_panel",
    "binary_sensor",
    "cover",
    "fan",
    "light",
    "lock",
    "sensor",
    "switch",
    "vacuum",
    "weather",
  ];

  for (const name of platformIntegrations) {
    test(`${name} has its own schema`, () => {
      assert.notEqual(schemaText(name), schemaText("automation"));
      assert.ok(!schemaText(name).includes("\"AutomationItem\""));
    });
  }

  test("a sensor file with a platform the schema doesn't know isn't reported", async () => {
    const text = [
      "- platform: influxdb",
      "  queries:",
      "    - name: Outside temperature",
      "      measurement: weather",
      "",
    ].join("\n");
    assert.deepEqual(await diagnostics("sensor", text), []);
  });

  test("a binary_sensor file isn't checked as automations", async () => {
    const text = ["- platform: workday", "  country: NL", ""].join("\n");
    assert.deepEqual(await diagnostics("binary_sensor", text), []);
  });

  test("camera has the camera schema, not the proxy one", () => {
    assert.ok(schemaText("camera").includes("\"OtherPlatform\""));
  });
});
