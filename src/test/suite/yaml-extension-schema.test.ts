import { strict as assert } from "node:assert";
import * as vscode from "vscode";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
  getLanguageService,
  SchemaPriority,
} from "yaml-language-server/out/src/languageservice/yamlLanguageService";
import {
  claimHomeAssistantFiles,
  CONTRIBUTOR,
  SCHEMA_CONTENT,
  SCHEMA_URI,
  schemaForResource,
  YAML_EXTENSION_ID,
} from "../../yamlExtension";

// Red Hat's YAML extension 2.0.0 also checks home-assistant documents, against SchemaStore
// schemas matched by file name: blueprints got the "Torque Blueprint" schema and template.yaml
// the AWS SAM one (hassio-addons/app-vscode#1136, #1137 and #1157). This extension now
// contributes, through Red Hat's API, a schema that accepts any home-assistant document.
suite("Red Hat YAML extension schemas", () => {
  const blueprint = vscode.Uri.file("/config/blueprints/automation/me/motion.yaml");
  const compose = vscode.Uri.file("/config/compose.yaml");
  const documents = [
    { uri: blueprint, languageId: "home-assistant" },
    { uri: compose, languageId: "yaml" },
  ];

  test("claims home-assistant documents only", () => {
    assert.equal(schemaForResource(blueprint.toString(), documents), SCHEMA_URI);
    assert.equal(schemaForResource(compose.toString(), documents), undefined);
    assert.equal(schemaForResource("file:///not/open.yaml", documents), undefined);
  });

  test("the schema URI's scheme names the contributor, as Red Hat routes by it", () => {
    assert.equal(vscode.Uri.parse(SCHEMA_URI).scheme, CONTRIBUTOR);
  });

  // A fake Red Hat YAML extension, which records what is registered with it
  function fakeYamlExtension(isActive: boolean) {
    const registered: {
      schema: string;
      requestSchema: (resource: string) => string | undefined;
      requestSchemaContent: (uri: string) => string | undefined;
    }[] = [];
    let activated = false;
    const extension = {
      isActive,
      activate: async () => {
        activated = true;
        return {
          registerContributor: (
            schema: string,
            requestSchema: (resource: string) => string | undefined,
            requestSchemaContent: (uri: string) => string | undefined,
          ) => {
            registered.push({ schema, requestSchema, requestSchemaContent });
            return true;
          },
        };
      },
    } as unknown as vscode.Extension<unknown>;
    return { extension, registered, activated: () => activated };
  }

  test("registers with Red Hat's extension while a home-assistant document is open", async () => {
    const yaml = fakeYamlExtension(false);
    const getExtension = (id: string) => (id === YAML_EXTENSION_ID ? yaml.extension : undefined);

    assert.equal(await claimHomeAssistantFiles(getExtension, () => documents), true);
    assert.equal(yaml.registered.length, 1);
    const [contributor] = yaml.registered;
    assert.equal(contributor.schema, CONTRIBUTOR);
    assert.equal(contributor.requestSchema(blueprint.toString()), SCHEMA_URI);
    assert.equal(contributor.requestSchema(compose.toString()), undefined);
    assert.equal(contributor.requestSchemaContent(SCHEMA_URI), SCHEMA_CONTENT);
  });

  test("doesn't start Red Hat's extension before it's needed", async () => {
    const yaml = fakeYamlExtension(false);
    const yamlOnly = [{ uri: compose, languageId: "yaml" }];

    assert.equal(await claimHomeAssistantFiles(() => yaml.extension, () => yamlOnly), false);
    assert.equal(yaml.activated(), false);
    assert.equal(yaml.registered.length, 0);

    // Once it runs, for any reason, it gets the contributor
    const running = fakeYamlExtension(true);
    assert.equal(await claimHomeAssistantFiles(() => running.extension, () => yamlOnly), true);
    assert.equal(running.registered.length, 1);
  });

  test("does nothing without Red Hat's extension", async () => {
    assert.equal(await claimHomeAssistantFiles(() => undefined, () => documents), false);
  });

  // The same YAML language server Red Hat's extension runs: a contributed schema comes before a
  // SchemaStore match, so the file is no longer checked against the unrelated schema
  test("the contributed schema replaces a SchemaStore match", async () => {
    const samLike = JSON.stringify({
      type: "object",
      required: ["AWSTemplateFormatVersion"],
    });
    const service = getLanguageService({
      schemaRequestService: async (uri: string) => (uri === SCHEMA_URI ? SCHEMA_CONTENT : samLike),
      workspaceContext: { resolveRelativePath: (relativePath: string) => relativePath },
      telemetry: undefined,
    } as any);
    service.configure({
      validate: true,
      schemas: [
        {
          uri: "https://example.invalid/sam.json",
          fileMatch: ["template.yaml"],
          priority: SchemaPriority.SchemaStore,
        },
      ],
    });
    const document = TextDocument.create(
      "file:///config/template.yaml",
      "yaml",
      1,
      "- sensor:\n    - name: Example\n      state: \"{{ 1 }}\"\n",
    );

    // Without the contributor, the SchemaStore match reports the file
    const before = await service.doValidation(document, false);
    assert.ok(before.length > 0, "the SchemaStore schema applies without the contributor");

    service.registerCustomSchemaProvider(async () => SCHEMA_URI);
    const after = await service.doValidation(document, false);
    assert.deepEqual(after.map((d) => d.message), []);
  });
});
