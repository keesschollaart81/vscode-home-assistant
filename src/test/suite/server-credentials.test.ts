import { strict as assert } from "node:assert";
import * as vscode from "vscode";
import { DidChangeConfigurationNotification } from "vscode-languageserver-protocol";
import { AuthManager } from "../../auth/manager";
import { AuthMiddleware } from "../../auth/middleware";
import {
  deliverCredentialsOnStart,
  deliverCredentialsOnTrust,
} from "../../auth/serverCredentials";

// At startup and when the workspace was trusted, the extension forced the server to get its
// URL and token by writing the setting vscode-ha-config.triggerConfigRefresh. VS Code refused
// the write, as the setting isn't registered, so the status bar wasn't updated and a trusted
// workspace's own credentials didn't reach the server.
suite("Credentials sent to the server at startup and on workspace trust", () => {
  // Made-up values, only for this test
  const secrets: Record<string, string> = {
    "home-assistant.url": "http://start-test.invalid:8123",
    "home-assistant.token": "start-test-token",
  };
  const workspace = { url: "http://trust-test.invalid:8123", token: "trust-test-token" };

  const contextWith = (values: Record<string, string>) =>
    ({
      secrets: {
        get: async (key: string) => values[key],
        store: async (): Promise<void> => undefined,
        delete: async (): Promise<void> => undefined,
      },
      globalState: {
        get: (): undefined => undefined,
        update: async (): Promise<void> => undefined,
      },
    }) as unknown as vscode.ExtensionContext;

  // A connection that hands over each configuration it is sent
  const recordingConnection = () => {
    const sent: any[] = [];
    let received: () => void = () => undefined;
    const first = new Promise<void>((resolve) => (received = resolve));
    const connection = {
      sendRequest: async (): Promise<undefined> => undefined,
      sendNotification: async (type: unknown, params: any): Promise<void> => {
        if (type === DidChangeConfigurationNotification.type) {
          sent.push(params.settings["vscode-ha-config"]);
          received();
        }
      },
    };
    return { connection, sent, first };
  };

  const statusBar = () => {
    const bar = { checks: 0, checkConnectionStatus: () => (bar.checks += 1) };
    return bar;
  };

  const settingWritten = () =>
    vscode.workspace.getConfiguration("vscode-ha-config").inspect("triggerConfigRefresh");

  test("startup sends the server its URL and token and updates the status bar", async () => {
    const { connection, sent, first } = recordingConnection();
    const bar = statusBar();

    await deliverCredentialsOnStart(contextWith(secrets), { _connection: connection }, bar);
    await first;

    assert.equal(sent[0].hostUrl, secrets["home-assistant.url"]);
    assert.equal(sent[0].longLivedAccessToken, secrets["home-assistant.token"]);
    assert.equal(bar.checks, 1);
    assert.equal(settingWritten()?.globalValue, undefined);
  });

  suite("with a workspace that sets its own connection", () => {
    const original = {
      usesWorkspaceCredentials: AuthManager.usesWorkspaceCredentials,
      resolveConnection: AuthManager.resolveConnection,
    };

    setup(() => {
      AuthManager.usesWorkspaceCredentials = () => true;
      AuthManager.resolveConnection = async () => ({
        url: { value: workspace.url, source: "workspace settings" },
        token: { value: workspace.token, source: "workspace settings" },
      });
    });

    teardown(() => {
      AuthManager.usesWorkspaceCredentials = original.usesWorkspaceCredentials;
      AuthManager.resolveConnection = original.resolveConnection;
    });

    test("granting trust sends the server the workspace's URL and token", async () => {
      const { connection, sent } = recordingConnection();
      await AuthMiddleware.install(contextWith({}), connection as never);
      // Count only what granting trust sends, not what installing the middleware sent
      sent.length = 0;
      const client = {
        isRunning: () => true,
        sendNotification: (type: unknown, params: unknown) =>
          connection.sendNotification(type, params),
      };
      const bar = statusBar();

      await deliverCredentialsOnTrust(client, bar);

      assert.equal(sent.length, 1);
      assert.equal(sent[0].hostUrl, workspace.url);
      assert.equal(sent[0].longLivedAccessToken, workspace.token);
      // The rest of the section goes too: the server resets settings a notification leaves out
      assert.equal(typeof sent[0].ignoreCertificates, "boolean");
      assert.equal(bar.checks, 1);
      assert.equal(settingWritten()?.globalValue, undefined);
    });

    test("granting trust updates the status bar when sending fails", async () => {
      const client = {
        isRunning: () => true,
        sendNotification: async (): Promise<void> => {
          throw new Error("connection closed");
        },
      };
      const bar = statusBar();

      await deliverCredentialsOnTrust(client, bar);

      assert.equal(bar.checks, 1);
    });

    test("granting trust sends nothing to a server that isn't running", async () => {
      let sends = 0;
      const client = {
        isRunning: () => false,
        sendNotification: async (): Promise<void> => {
          sends += 1;
        },
      };
      const bar = statusBar();

      await deliverCredentialsOnTrust(client, bar);

      assert.equal(sends, 0);
      assert.equal(bar.checks, 1);
    });
  });
});
