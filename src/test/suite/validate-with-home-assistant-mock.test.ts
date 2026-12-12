import { strict as assert } from "node:assert";
import { TextDocument } from "vscode-languageserver-textdocument";
import { Diagnostic } from "vscode-languageserver-protocol";
import { getLanguageService } from "yaml-language-server/out/src/languageservice/yamlLanguageService";
import { HomeAssistantLanguageService } from "../../language-service/src/haLanguageService";
import { SchemaServiceForIncludes } from "../../language-service/src/schemas/schemaService";
import { HomeAssistantConfiguration } from "../../language-service/src/haConfig/haConfig";
import {
  ValidateConfigError,
  ValidateConfigRequest,
  ValidateConfigResult,
} from "../../language-service/src/home-assistant/haConnection";

// Home Assistant's validate_config command checks automations and scripts, and its errors are
// shown where they are in the document

class MockFileAccessor {
  async getFileContents(): Promise<string> {
    return "";
  }
  getRelativePath(): string {
    return "";
  }
  getRelativePathAsFileUri(): string {
    return "";
  }
  async getFilesInFolderRelativeFromAsFileUri(): Promise<string[]> {
    return [];
  }
}

suite("Validate with Home Assistant", () => {
  let languageService: HomeAssistantLanguageService;
  let requests: ValidateConfigRequest[];
  // What the mock Home Assistant answers to a request
  let answer: (request: ValidateConfigRequest) => Promise<ValidateConfigResult | undefined>;
  let configuration: { isConfigured: boolean; validateWithHomeAssistant: boolean };
  // The diagnostics the language service publishes, as Home Assistant's messages
  let published: string[][];

  setup(async () => {
    requests = [];
    published = [];
    answer = async () => ({});
    configuration = { isConfigured: true, validateWithHomeAssistant: true };
    const connection = {
      tryConnect: async (): Promise<void> => undefined,
      getAreaCompletions: async (): Promise<never[]> => [],
      getDeviceCompletions: async (): Promise<never[]> => [],
      getFloorCompletions: async (): Promise<never[]> => [],
      getLabelCompletions: async (): Promise<never[]> => [],
      getHassEntities: async (): Promise<undefined> => undefined,
      getHassEntityRegistry: async () => ({}),
      getHassServices: async (): Promise<undefined> => undefined,
      validateConfig: (request: ValidateConfigRequest) => {
        requests.push(request);
        return answer(request);
      },
    };
    languageService = new HomeAssistantLanguageService(
      getLanguageService({
        schemaRequestService: async () => "",
        workspaceContext: null as any,
        telemetry: undefined,
      }),
      new HomeAssistantConfiguration(new MockFileAccessor() as any),
      connection as any,
      [],
      await SchemaServiceForIncludes.create(),
      (_uri: string, diagnostics: Diagnostic[]) => {
        published.push(
          diagnostics
            .filter((d) => d.code === "invalid-config")
            .map((d) => (typeof d.message === "string" ? d.message : d.message.value)),
        );
      },
      () => undefined,
      configuration as any,
    );
  });

  let version = 0;
  // Home Assistant's errors for the text, as "line:column-column message"
  async function errors(text: string): Promise<string[]> {
    const document = TextDocument.create(`file:///validate-${++version}.yaml`, "yaml", 1, text);
    const diagnostics = await languageService.getDiagnostics(document);
    return diagnostics
      .filter((d) => d.code === "invalid-config")
      .map((d) => {
        const { start, end } = d.range;
        return `${start.line}:${start.character}-${end.character} ${d.message}`;
      })
      .sort();
  }

  const invalid = (...errs: ValidateConfigError[]) => ({
    valid: false,
    error: errs[0]?.message ?? null,
    errors: errs,
  });

  test("sends each automation's blocks, with the singular keys as plural", async () => {
    const text = [
      "- id: one",
      "  trigger:",
      "    - platform: state",
      "      entity_id: light.kitchen",
      "  condition: []",
      "  action:",
      "    - action: light.turn_on",
      "- id: two",
      "  triggers:",
      "    trigger: time",
      "    at: 12:00:00",
      "  conditions:",
      "    - condition: state",
      "      entity_id: sun.sun",
      "      state: on",
      "  actions:",
      "    action: light.turn_off",
      "",
    ].join("\n");
    assert.deepEqual(await errors(text), []);
    assert.deepEqual(requests, [
      {
        triggers: [{ platform: "state", entity_id: "light.kitchen" }],
        actions: [{ action: "light.turn_on" }],
      },
      {
        // Read as Home Assistant reads YAML (1.1): 12:00:00 is a number of seconds, on is true
        triggers: { trigger: "time", at: 43200 },
        conditions: [{ condition: "state", entity_id: "sun.sun", state: true }],
        actions: { action: "light.turn_off" },
      },
    ]);
  });

  test("shows each error at its path", async () => {
    answer = async () => ({
      triggers: { valid: true, error: null, errors: [] },
      actions: invalid(
        { message: "Entity ID nope is an invalid entity ID", path: [0, "target", "entity_id"] },
        { message: "required key not provided", path: [1, "data", "message"] },
        { message: "extra keys not allowed", path: [1, "wat"], code: "extra_keys_not_allowed" },
        { message: "Unexpected value for condition", path: [2] },
        // Past what's written from the start: shown at the block's key
        { message: "required key not provided", path: [3, "sequence", 0, "action"] },
      ),
    });
    const text = [
      "automation:",
      "  - triggers:",
      "      - trigger: homeassistant",
      "        event: start",
      "    actions:",
      "      - action: light.turn_on",
      "        target:",
      "          entity_id: nope",
      "      - action: notify.notify",
      "        data:",
      "          title: Hi",
      "        wat: 1",
      "      - condition: nope",
      "",
    ].join("\n");
    assert.deepEqual(await errors(text), [
      "11:8-11 extra keys not allowed",
      "12:8-23 Unexpected value for condition",
      "4:4-11 required key not provided: [3].sequence[0].action",
      "7:21-25 Entity ID nope is an invalid entity ID",
      // Shown at data, which exists, and named past it
      "9:8-12 required key not provided: message",
    ]);
  });

  test("shows an error without a path at the block's key, and a single item as item 0", async () => {
    answer = async () => ({
      triggers: { valid: false, error: "Invalid trigger", errors: undefined },
      actions: invalid({ message: "expected a dictionary", path: [0, "data"] }),
    });
    const text = [
      "- triggers:",
      "    trigger: nope",
      "  actions:",
      "    action: light.turn_on",
      "    data: 5",
      "",
    ].join("\n");
    assert.deepEqual(await errors(text), [
      "0:2-10 Invalid trigger",
      "4:10-11 expected a dictionary",
    ]);
  });

  test("checks a script's sequence as actions, nested steps as part of it", async () => {
    answer = async () => ({
      actions: invalid({
        message: "Unknown action",
        path: [0, "repeat", "sequence", 0, "action"],
      }),
    });
    const text = [
      "morning:",
      "  alias: Morning",
      "  sequence:",
      "    - repeat:",
      "        count: 2",
      "        sequence:",
      "          - action: light.nope",
      "",
    ].join("\n");
    assert.deepEqual(await errors(text), ["6:20-30 Unknown action"]);
    assert.equal(requests.length, 1);
    assert.deepEqual(Object.keys(requests[0]), ["actions"]);
  });

  test("leaves out blueprints, tagged blocks, empty blocks and things that only look alike", async () => {
    const text = [
      "automation:",
      "  - triggers:",
      "      - trigger: state",
      "        entity_id: !secret door",
      "    conditions:",
      "    actions:",
      "      - action: light.turn_on",
      "views:",
      "  - cards:",
      "      - type: button",
      "        tap_action:",
      "          action: perform-action",
      "        trigger: something",
      "---",
      "blueprint:",
      "  name: Test",
      "triggers:",
      "  - trigger: state",
      "    entity_id: !input sensor",
      "actions: []",
      "",
    ].join("\n");
    assert.deepEqual(await errors(text), []);
    // Only the automation's actions: its triggers have a tag and its conditions are empty
    assert.deepEqual(requests, [{ actions: [{ action: "light.turn_on" }] }]);
  });

  test("doesn't send an unchanged automation again", async () => {
    const text = "- triggers:\n    - trigger: homeassistant\n      event: start\n  actions: []\n";
    await errors(text);
    await errors(text);
    await errors(text.replace("start", "shutdown"));
    assert.equal(requests.length, 2);
  });

  test("shows nothing when Home Assistant gives no answer or refuses", async () => {
    const text = "- triggers:\n    - trigger: homeassistant\n      event: start\n";
    answer = async () => undefined;
    assert.deepEqual(await errors(text), []);
    answer = async () => {
      throw { code: "unknown_command", message: "Unknown command." };
    };
    assert.deepEqual(await errors(text), []);
    // Not asked again for a while after it refuses
    assert.deepEqual(await errors(text.replace("start", "shutdown")), []);
    assert.equal(requests.length, 2);
  });

  test("publishes the other diagnostics when Home Assistant doesn't answer, and asks again later", async () => {
    (languageService as any).validateConfigTimeoutMs = 20;
    const text = "- triggers:\n    - trigger: homeassistant\n      event: start\n";
    answer = () => new Promise(() => undefined); // never answers
    assert.deepEqual(await errors(text), []);
    // The unanswered request isn't kept, so the next check asks again
    answer = async () => ({
      triggers: invalid({ message: "Invalid trigger", path: [0] }),
    });
    assert.deepEqual(await errors(text), ["1:6-28 Invalid trigger"]);
    assert.equal(requests.length, 2);
  });

  test("skips a block that refers to itself through an alias, and checks the others", async () => {
    const text = [
      "- triggers:",
      "    - trigger: homeassistant",
      "      event: start",
      "  actions: &steps",
      "    - variables:",
      "        again: *steps",
      "- triggers:",
      "    - trigger: homeassistant",
      "      event: shutdown",
      "",
    ].join("\n");
    assert.deepEqual(await errors(text), []);
    // The first automation can't be sent; the second is
    assert.deepEqual(requests, [
      { triggers: [{ trigger: "homeassistant", event: "shutdown" }] },
    ]);
  });

  test("doesn't send a value an alias takes from a tagged one", async () => {
    const text = [
      "- triggers:",
      "    - trigger: state",
      "      entity_id: &door !secret door",
      "  actions:",
      "    - action: light.turn_on",
      "      target:",
      "        entity_id: *door",
      "",
    ].join("\n");
    assert.deepEqual(await errors(text), []);
    // Both blocks hold the secret (one through the alias), so nothing is sent
    assert.deepEqual(requests, []);
  });

  test("checks an automation's other blocks when its triggers are included", async () => {
    const text = [
      "- triggers: !include triggers.yaml",
      "  actions:",
      "    - action: light.turn_on",
      "",
    ].join("\n");
    await errors(text);
    assert.deepEqual(requests, [{ actions: [{ action: "light.turn_on" }] }]);
  });

  test("forgets answers and refusals for a new connection", async () => {
    const text = "- triggers:\n    - trigger: homeassistant\n      event: start\n";
    answer = async () => {
      throw { code: "unknown_command", message: "Unknown command." };
    };
    await errors(text);
    // Refused: not asked again while connected to the same instance
    await errors(text);
    assert.equal(requests.length, 1);

    languageService.resetHomeAssistantValidation();
    answer = async () => ({ triggers: { valid: true, error: null, errors: [] } });
    await errors(text);
    await errors(text);
    // Asked again after the reset, then answered from the cache
    assert.equal(requests.length, 2);
  });

  test("ignores a refusal from before a new connection", async () => {
    const text = "- triggers:\n    - trigger: homeassistant\n      event: start\n";
    let refuse: () => void = () => undefined;
    let asked: () => void = () => undefined;
    const sent = new Promise<void>((resolve) => {
      asked = resolve;
    });
    answer = () =>
      new Promise((_, reject) => {
        refuse = () => reject({ code: "unknown_command", message: "Unknown command." });
        asked();
      });
    const pending = errors(text);
    // The request is on its way when the connection changes, and refused after that
    await sent;
    languageService.resetHomeAssistantValidation();
    refuse();
    await pending;
    answer = async () => ({ triggers: { valid: true, error: null, errors: [] } });
    await errors(text);
    assert.equal(requests.length, 2);
  });

  test("doesn't publish the check of text that changed while it waited", async () => {
    const document = TextDocument.create(
      "file:///published.yaml",
      "yaml",
      1,
      "- triggers:\n    - trigger: homeassistant\n      event: start\n",
    );
    // The first text's request waits until it's let go; the second's is answered at once
    let letGo: () => void = () => undefined;
    let asked: () => void = () => undefined;
    const sent = new Promise<void>((resolve) => {
      asked = resolve;
    });
    answer = (request) => {
      if (JSON.stringify(request).includes("start")) {
        return new Promise((resolve) => {
          letGo = () => resolve({ triggers: { valid: true, error: null, errors: [] } });
          asked();
        });
      }
      return Promise.resolve({ triggers: invalid({ message: "Invalid trigger", path: [0] }) });
    };

    const first = languageService.publishDiagnostics(document);
    await sent;
    // Edited while the first check waits for Home Assistant (the open documents are updated
    // in place, as here)
    TextDocument.update(
      document,
      [{ text: "- triggers:\n    - trigger: homeassistant\n      event: shutdown\n" }],
      2,
    );
    await languageService.publishDiagnostics(document);
    letGo();
    await first;
    // Only the newer check is published: the older one finished last, but would hide its error
    assert.deepEqual(published, [["Invalid trigger"]]);
  });

  test("doesn't ask when the setting is off", async () => {
    configuration.validateWithHomeAssistant = false;
    assert.deepEqual(
      await errors("- triggers:\n    - trigger: homeassistant\n      event: start\n"),
      [],
    );
    assert.equal(requests.length, 0);
  });
});
