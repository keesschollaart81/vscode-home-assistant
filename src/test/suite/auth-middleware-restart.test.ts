import { strict as assert } from "node:assert";
import * as vscode from "vscode";
import { State } from "vscode-languageclient";
import { DidChangeConfigurationNotification } from "vscode-languageserver-protocol";
import { AuthMiddleware } from "../../auth/middleware";

// The language client opens a new connection each time it starts the server, including the
// restart after a crash. The auth middleware, which gives the server its token and URL, was
// installed only on the first, so a restarted server stayed "Not Configured".
suite("Auth middleware on a restarted server", () => {
  const context = {
    secrets: {
      get: async (): Promise<undefined> => undefined,
      store: async (): Promise<void> => undefined,
      delete: async (): Promise<void> => undefined,
    },
    globalState: { get: (): undefined => undefined, update: async (): Promise<void> => undefined },
  } as unknown as vscode.ExtensionContext;

  // A language client whose state changes the test triggers, with its private connection
  function fakeClient() {
    const listeners: ((event: { newState: State }) => void)[] = [];
    const client = {
      _connection: undefined as unknown,
      onDidChangeState: (listener: (event: { newState: State }) => void): vscode.Disposable => {
        listeners.push(listener);
        return { dispose: () => listeners.splice(listeners.indexOf(listener), 1) };
      },
      start(connection: unknown, state = State.Running) {
        client._connection = connection;
        listeners.forEach((listener) => listener({ newState: state }));
      },
    };
    return client;
  }

  const connection = () => {
    const send = {
      sendRequest: async (): Promise<undefined> => undefined,
      sendNotification: async (): Promise<void> => undefined,
    };
    return { connection: { ...send }, original: send };
  };

  test("installs on the connection of every start", () => {
    const client = fakeClient();
    const disposable = AuthMiddleware.installOnEveryStart(context, client);

    const first = connection();
    client.start(first.connection);
    const afterCrash = connection();
    client.start(afterCrash.connection);

    for (const { connection: c, original } of [first, afterCrash]) {
      assert.notEqual(c.sendNotification, original.sendNotification);
      assert.notEqual(c.sendRequest, original.sendRequest);
    }
    disposable.dispose();
  });

  test("gives the server on every connection its URL and token", async () => {
    // Made-up values, only for this test
    const secrets: Record<string, string> = {
      "home-assistant.url": "http://restart-test.invalid:8123",
      "home-assistant.token": "restart-test-token",
    };
    const withSecrets = {
      ...context,
      secrets: { ...context.secrets, get: async (key: string) => secrets[key] },
    } as unknown as vscode.ExtensionContext;
    const client = fakeClient();
    const disposable = AuthMiddleware.installOnEveryStart(withSecrets, client);

    // A connection that hands over the first configuration it is sent
    const recording = () => {
      let received: (settings: unknown) => void = () => undefined;
      const settings = new Promise<any>((resolve) => (received = resolve));
      const send = {
        sendRequest: async (): Promise<undefined> => undefined,
        sendNotification: async (type: unknown, params: any): Promise<void> => {
          if (type === DidChangeConfigurationNotification.type) {
            received(params.settings);
          }
        },
      };
      return { connection: { ...send }, settings };
    };

    const first = recording();
    client.start(first.connection);
    const afterCrash = recording();
    client.start(afterCrash.connection);

    for (const { settings } of [first, afterCrash]) {
      const sent = (await settings)["vscode-ha-config"];
      assert.equal(sent.hostUrl, secrets["home-assistant.url"]);
      assert.equal(sent.longLivedAccessToken, secrets["home-assistant.token"]);
    }
    disposable.dispose();
  });

  test("installs once per connection", () => {
    const client = fakeClient();
    const disposable = AuthMiddleware.installOnEveryStart(context, client);

    const only = connection();
    client.start(only.connection);
    const wrapped = only.connection.sendNotification;
    client.start(only.connection);
    assert.equal(only.connection.sendNotification, wrapped);
    disposable.dispose();
  });

  test("waits for the client to be running", () => {
    const client = fakeClient();
    const disposable = AuthMiddleware.installOnEveryStart(context, client);

    const starting = connection();
    client.start(starting.connection, State.Starting);
    assert.equal(starting.connection.sendNotification, starting.original.sendNotification);
    disposable.dispose();
  });
});
