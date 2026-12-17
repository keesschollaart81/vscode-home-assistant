import { strict as assert } from "node:assert";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import * as vscode from "vscode";
import { callServiceAndReport, RequestSender } from "../../commands/callService";
import {
  reloadInputs,
  reloadMenuItems,
  showReloadIntegrations,
} from "../../commands/reloadCommands";
import { HaConnection } from "../../language-service/src/home-assistant/haConnection";
import { findReloadActions } from "../../language-service/src/home-assistant/reloadActions";

// The menu was a fixed list, so most of it failed in a Home Assistant without those
// integrations in YAML, and each failure was shown together with "called!".
suite("Reload menu", () => {
  // As Home Assistant answers GET /api/services, cut down
  const services: any[] = [
    {
      domain: "homeassistant",
      services: {
        reload_all: { fields: {} },
        reload_core_config: { fields: {} },
        reload_config_entry: { fields: { entry_id: { required: true } } },
        restart: { fields: {} },
      },
    },
    { domain: "hassio", services: { mount_reload: { fields: { device_id: { required: true } } } } },
    { domain: "conversation", services: { reload: { fields: { agent_id: {}, language: {} } } } },
    { domain: "scheduler", services: { reload_storage: { fields: {} } } },
    { domain: "mqtt", services: { reload: { fields: {} }, publish: { fields: {} } } },
    { domain: "input_text", services: { reload: { fields: {} } } },
    { domain: "input_number", services: { reload: { fields: {} } } },
    { domain: "with_target", services: { reload: { fields: {}, target: { entity: [{}] } } } },
    {
      domain: "with_section",
      services: { reload: { fields: { more: { fields: { what: { required: true } } } } } },
    },
  ];

  suite("the actions", () => {
    test("are those that can be called as they are", () => {
      assert.deepEqual(
        findReloadActions(services).map(({ domain, service }) => `${domain}.${service}`),
        [
          "homeassistant.reload_all",
          "homeassistant.reload_core_config",
          "conversation.reload",
          "scheduler.reload_storage",
          "mqtt.reload",
          "input_text.reload",
          "input_number.reload",
        ],
      );
    });

    test("get readable names, sorted, without reload all", () => {
      assert.deepEqual(
        reloadMenuItems(findReloadActions(services)).map(({ label }) => label),
        ["Conversation", "Core configuration", "Input number", "Input text", "MQTT", "Scheduler: storage"],
      );
    });
  });

  suite("the language server", () => {
    let errors: unknown[][];
    const originalConsole = globalThis.console;

    setup(() => {
      errors = [];
      // All of console: VS Code's extension host ignores changes to its methods
      globalThis.console = {
        ...originalConsole,
        error: (...args: unknown[]) => void errors.push(args),
        log: () => undefined,
      };
    });

    teardown(() => {
      globalThis.console = originalConsole;
      // What console.error gets becomes a notification, and the client shows the failure already
      assert.deepEqual(errors, []);
    });

    async function withConnection<T>(
      answer: (request: http.IncomingMessage, response: http.ServerResponse) => void,
      run: (connection: HaConnection) => Promise<T>,
    ): Promise<T> {
      const server = http.createServer(answer);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        return await run(
          new HaConnection({
            isConfigured: true,
            token: "secret-token",
            url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          } as any),
        );
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }

    function json(response: http.ServerResponse, status: number, body: unknown): void {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    }

    // Has the actions above, and refuses to call any
    const refusing = (request: http.IncomingMessage, response: http.ServerResponse): void =>
      request.method === "GET"
        ? json(response, 200, services)
        : json(response, 400, { message: "Invalid config" });

    test("asks Home Assistant for its reload actions", async () => {
      const result = await withConnection((request, response) => {
        assert.equal(request.url, "/api/services");
        json(response, 200, services);
      }, (connection) => connection.getReloadActions());
      assert.deepEqual(result, { success: true, actions: findReloadActions(services) });
    });

    test("says why it can't get them, without the token", async () => {
      const refused: any = await withConnection(
        (_request, response) => json(response, 401, { message: "Nope" }),
        (connection) => connection.getReloadActions(),
      );
      assert.equal(refused.success, false);
      assert.match(refused.error, /401.*Nope/);
      assert.ok(!refused.error.includes("secret-token"));

      const notSetUp: any = await new HaConnection({ isConfigured: false } as any).getReloadActions();
      assert.deepEqual(notSetUp, {
        success: false,
        error: "The connection to Home Assistant isn't set up",
      });
    });

    test("tells a call that worked from one that failed", async () => {
      const worked = await withConnection(
        (_request, response) => json(response, 200, []),
        (connection) => connection.callService("mqtt", "reload", undefined),
      );
      assert.deepEqual(worked, { success: true });

      const failed: any = await withConnection(refusing, (connection) =>
        connection.callService("mqtt", "reload", undefined),
      );
      assert.equal(failed.success, false);
      assert.equal(failed.connectionLost, false);
      assert.match(failed.error, /Invalid config/);
    });

    test("says so when Home Assistant doesn't have the action", async () => {
      const result: any = await withConnection(refusing, (connection) =>
        connection.callService("filter", "reload", undefined),
      );
      assert.match(result.error, /doesn't have this action/);
    });

    test("doesn't wait for ever for the actions", async () => {
      // Refuses calls, and never answers when asked for its actions
      const silent = (request: http.IncomingMessage, response: http.ServerResponse): void => {
        if (request.method === "POST") {
          json(response, 400, { message: "Invalid config" });
        }
      };
      await withConnection(silent, async (connection) => {
        (connection as any).servicesTimeoutMs = 100;
        const list: any = await connection.getReloadActions();
        assert.equal(list.success, false);
        assert.match(list.error, /timeout of 100ms exceeded/);

        // The failure of the call itself is still the one returned
        const call: any = await connection.callService("mqtt", "reload", undefined);
        assert.match(call.error, /Invalid config/);
      });
    }).timeout(5000);

    test("notices that the connection ended before the answer", async () => {
      const dropped: any = await withConnection(
        (request) => void request.socket.destroy(),
        (connection) => connection.callService("homeassistant", "restart", undefined),
      );
      assert.equal(dropped.connectionLost, true);
      const proxied: any = await withConnection(
        (_request, response) => json(response, 502, {}),
        (connection) => connection.callService("homeassistant", "restart", undefined),
      );
      assert.equal(proxied.connectionLost, true);
    });
  });

  suite("the commands", () => {
    const window = vscode.window as any;
    const original = {
      showInformationMessage: window.showInformationMessage,
      showErrorMessage: window.showErrorMessage,
      showQuickPick: window.showQuickPick,
    };
    let shown: string[];
    let picks: string[] | undefined;
    let calls: string[];

    setup(() => {
      shown = [];
      picks = undefined;
      calls = [];
      window.showInformationMessage = async (text: string): Promise<void> => void shown.push(`info: ${text}`);
      window.showErrorMessage = async (text: string): Promise<void> => void shown.push(`error: ${text}`);
      // Chooses MQTT
      window.showQuickPick = async (items: any[]) => {
        picks = items.map(({ description }) => description);
        return items.find(({ label }) => label === "MQTT");
      };
      assert.notEqual(vscode.window.showQuickPick, original.showQuickPick);
    });

    teardown(() => {
      Object.assign(window, original);
    });

    const client = (callResult: any, listResult?: any): RequestSender => ({
      sendRequest: async (method: string, params?: any): Promise<any> => {
        if (method === "getReloadActions") {
          return listResult ?? { success: true, actions: findReloadActions(services) };
        }
        calls.push(`${params.domain}.${params.service}`);
        return callResult;
      },
    });
    const failure = { success: false, error: "Boom", connectionLost: false };

    test("the menu calls the action chosen and says it worked", async () => {
      await showReloadIntegrations(client({ success: true }));
      assert.ok(picks?.includes("input_text.reload"));
      assert.ok(!picks?.includes("filter.reload"));
      assert.deepEqual(calls, ["mqtt.reload"]);
      assert.deepEqual(shown, ["info: Home Assistant service mqtt.reload called!"]);
    });

    test("a failure is shown once, and not as called", async () => {
      await showReloadIntegrations(client(failure));
      assert.deepEqual(shown, ["error: Home Assistant service mqtt.reload failed: Boom"]);
    });

    test("without a connection there's an error and no menu", async () => {
      await showReloadIntegrations(client(failure, { success: false, error: "No connection" }));
      assert.equal(picks, undefined);
      assert.deepEqual(shown, [
        "error: Can't get the integrations to reload from Home Assistant: No connection",
      ]);
    });

    test("only the inputs Home Assistant has are reloaded", async () => {
      await reloadInputs(client({ success: true }));
      assert.deepEqual(calls.sort(), ["input_number.reload", "input_text.reload"]);
      assert.deepEqual(shown, ["info: Home Assistant inputs reload called!"]);
    });

    test("a lost connection is only expected of a restart", async () => {
      const lost = { success: false, error: "socket hang up", connectionLost: true };
      const restart = { domain: "homeassistant", service: "restart" };
      await callServiceAndReport(client(lost), restart, { restarts: true });
      assert.match(shown[0], /^info: .*normal while it restarts/);
      await callServiceAndReport(client(lost), { domain: "mqtt", service: "reload" });
      assert.match(shown[1], /^error: .*socket hang up/);
      await callServiceAndReport(client(failure), restart, { restarts: true });
      assert.match(shown[2], /^error: .*Boom/);
    });
  });
});
