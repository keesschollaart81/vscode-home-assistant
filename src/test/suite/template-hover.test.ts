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

  // Runs against a server that answers every request with a status and a message: as JSON, or
  // as text when it's a Buffer
  async function withConnection<T>(
    status: number,
    message: string | Buffer,
    run: (connection: HaConnection, configuration: any) => Promise<T>,
  ): Promise<T> {
    const server = http.createServer((_request, response) => {
      const isText = typeof message !== "string";
      response.writeHead(status, { "Content-Type": isText ? "text/plain" : "application/json" });
      response.end(isText ? message : JSON.stringify({ message }));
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

  async function hover(line: number, message: string | Buffer, status = 400): Promise<string> {
    return withConnection(status, message, async (connection, configuration) => {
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
    assert.ok(logs.some(([first]) => String(first).includes("HTTP 400")));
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

  // Home Assistant answers a wrong token with text: it isn't what the template renders to
  test("an answer with an error status that isn't JSON shows as an error", async () => {
    const text = await hover(2, Buffer.from("401: Unauthorized"), 401);
    assert.match(text, /❌ HTTP 401: Unauthorized/);
    assert.deepEqual(errors, []);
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
      // Filters and tests don't count, names they're applied to do
      ["{{ unknown_name | room }}", []],
      ["{{ unknown_name is not room }}", []],
      ["{{ room | default(brightness) }}", ["room", "brightness"]],
      // The template's own names count where they aren't defined yet, or not any more
      ["{% set trigger = trigger.id %}{{ trigger }}", ["trigger"]],
      ["{% set trigger = 'local' %}{{ trigger }}", []],
      ["{% for room in room %}{{ room }}{% endfor %}", ["room"]],
      ["{% for room in [1] if room %}{{ room }}{% endfor %}", []],
      ["{% for x in (room if x else []) %}{{ x }}{% endfor %}", ["room"]],
      ["{% for room in [1] %}{{ room }}{% endfor %}{{ room }}", ["room"]],
      ["{% set room %}{{ room }}{% endset %}", ["room"]],
      ["{%- set room -%}x{%- endset -%}{{ room }}", []],
      ["{% set ns = namespace(room=1) %}{% set ns.room = trigger.id %}{{ ns.room }}", ["trigger"]],
      ["{% macro m(room, x=trigger) %}{{ room }}{% endmacro %}{{ m(1) }}", ["trigger"]],
      ["{% from 'tools.jinja' import room %}{{ room() }}", []],
    ];
    for (const [template, expected] of cases) {
      assert.deepEqual(runtimeNamesInTemplate(template, text), expected, template);
    }
    assert.deepEqual(runtimeNamesInTemplate("{{ trigger.id }}", "a: [unclosed"), ["trigger"]);
  });
});
