import { strict as assert } from "node:assert";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { MarkupContent } from "vscode-languageserver-protocol";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getLanguageService } from "yaml-language-server/out/src/languageservice/yamlLanguageService";
import { HomeAssistantConfiguration } from "../../language-service/src/haConfig/haConfig";
import { HomeAssistantLanguageService } from "../../language-service/src/haLanguageService";
import { HaConnection } from "../../language-service/src/home-assistant/haConnection";
import { SchemaServiceForIncludes } from "../../language-service/src/schemas/schemaService";
import { runtimeNamesInTemplate } from "../../language-service/src/utils/templateNames";

// Hovering a template renders it with Home Assistant's API, without the automation's own
// variables. Home Assistant answers 400 to such a template, and the language server showed
// three notifications for it, on every hover.
suite("Template hover", () => {
  const blueprint = `variables:
  zone_entity: !input zone_entity
  zone_state: "{{ states[zone_entity].name }}"
conditions:
  - condition: template
    value_template: "{{ state_attr('sun.sun', 'x') | nofilter }}"
`;
  const undefinedError =
    "Error rendering template: UndefinedError: AllStates object has no element Undefined";

  let errors: unknown[][];
  let logs: unknown[][];
  const originalConsole = globalThis.console;

  setup(() => {
    errors = [];
    logs = [];
    // All of console: VS Code's extension host ignores changes to its methods
    globalThis.console = {
      ...originalConsole,
      error: (...args: unknown[]) => void errors.push(args),
      log: (...args: unknown[]) => void logs.push(args),
    };
  });

  teardown(() => {
    globalThis.console = originalConsole;
  });

  // Runs against a server that answers every request with a status and a message
  async function withConnection<T>(
    status: number,
    message: string,
    run: (connection: HaConnection, configuration: any) => Promise<T>,
  ): Promise<T> {
    const server = http.createServer((_request, response) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ message }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const configuration = {
      isConfigured: true,
      autoRenderTemplates: true,
      token: "token",
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    };
    try {
      return await run(new HaConnection(configuration as any), configuration);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  async function hover(line: number, message: string): Promise<string> {
    return withConnection(400, message, async (connection, configuration) => {
      // Only the template API is needed: the registries aren't
      (connection as any).getHassEntities = async (): Promise<any> => undefined;
      (connection as any).getHassServices = async (): Promise<any> => undefined;
      const languageService = new HomeAssistantLanguageService(
        getLanguageService({
          schemaRequestService: async () => "{}",
          workspaceContext: { resolveRelativePath: (relativePath: string) => relativePath } as any,
          telemetry: undefined,
        }),
        new HomeAssistantConfiguration({ getFileContents: () => "" } as any),
        connection,
        [],
        await SchemaServiceForIncludes.create(),
        () => { /* not needed in this test */ },
        () => { /* not needed in this test */ },
        configuration,
      );
      const document = TextDocument.create("file:///config/template-hover.yaml", "yaml", 1, blueprint);
      const character = blueprint.split("\n")[line].indexOf("{{") + 4;
      const result = await languageService.onHover(document, { line, character });
      assert.ok(result);
      return (result.contents as MarkupContent).value;
    });
  }

  test("a template with the automation's variables says it can't be previewed, without a notification", async () => {
    const text = await hover(2, undefinedError);
    assert.match(text, /can't be previewed here\. It uses zone_entity, which only has a value when it runs/);
    assert.match(text, /UndefinedError: AllStates object has no element Undefined/);
    assert.deepEqual(errors, []);
    assert.ok(logs.some(([first]) => String(first).includes("UndefinedError")));
  });

  test("a mistake in a template shows Home Assistant's error, without a notification", async () => {
    const text = await hover(5, "Error rendering template: TemplateAssertionError: No filter named 'nofilter'.");
    assert.match(text, /❌ TemplateAssertionError: No filter named 'nofilter'/);
    assert.ok(!text.includes("can't be previewed"), text);
    assert.deepEqual(errors, []);
  });

  test("a syntax error shows as one, also with the automation's variables", async () => {
    const text = await hover(2, "Error rendering template: TemplateSyntaxError: unexpected '}'");
    assert.ok(!text.includes("can't be previewed"), text);
  });

  test("other failed calls are reported once, with the answer", async () => {
    await withConnection(500, "Nope", (connection) => connection.callApi("get", "error_log"));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].length, 1);
    assert.match(String(errors[0][0]), /Error calling API error_log: .*HTTP 500.*: Nope$/);
  });

  test("finds the names that only have a value at run time", () => {
    const text = `fields:
  brightness:
    selector:
sequence:
  - variables:
      room: kitchen
  - action: weather.get_forecasts
    response_variable: forecast
`;
    const cases: [string, string[]][] = [
      ["{{ states[room].name }}", ["room"]],
      ["{{ brightness + 1 }} {{ forecast['weather.home'] }}", ["brightness", "forecast"]],
      ["{% if trigger.to_state.state == 'on' %}on{% endif %}", ["trigger"]],
      ["{{ repeat.index }}", ["repeat"]],
      // Text, attributes, arguments, comments and the template's own variables don't count
      ["{{ states('room') }} room", []],
      ["{{ state_attr('a.b', 'c').room }}", []],
      ["{{ func(room=1) }}", []],
      ["{# room #}{{ 1 }}", []],
      ["{% set room = 'x' %}{{ room }}", []],
      ["{% for room in ['x'] %}{{ room }}{% endfor %}", []],
      ["{{ func(room == 1) }}", ["room"]],
      ["{{ unknown_name }}", []],
    ];
    for (const [template, expected] of cases) {
      assert.deepEqual(runtimeNamesInTemplate(template, text), expected, template);
    }
    assert.deepEqual(runtimeNamesInTemplate("{{ trigger.id }}", "a: [unclosed"), ["trigger"]);
  });
});
