import { MessageConnection } from "vscode-jsonrpc";
import { DidChangeConfigurationNotification } from "vscode-languageserver-protocol";
import * as vscode from "vscode";
import { AuthManager } from "./manager";
import { AuthMiddleware } from "./middleware";

/** The parts of the language client these functions use */
export interface CredentialsClient {
  isRunning(): boolean;
  sendNotification(type: typeof DidChangeConfigurationNotification.type, params: unknown): Promise<void>;
}

/** The parts of the status bar these functions use */
export interface ConnectionStatus {
  checkConnectionStatus(): unknown;
}

/**
 * Sends the server the extension's settings in a workspace/didChangeConfiguration
 * notification. It goes through the auth middleware on the client's connection, which adds the
 * URL and token the extension resolves (from SecretStorage, the environment or a trusted
 * workspace's settings).
 */
export async function sendServerConfiguration(client: CredentialsClient): Promise<void> {
  if (!client.isRunning()) {
    return;
  }
  // A plain copy of the section, as the language client sends it when a setting changes:
  // the server resets settings that the notification leaves out
  const settings = JSON.parse(
    JSON.stringify(vscode.workspace.getConfiguration("vscode-ha-config")),
  ) as Record<string, unknown>;
  await client.sendNotification(DidChangeConfigurationNotification.type, {
    settings: { "vscode-ha-config": settings },
  });
}

/**
 * Once the language client has started, makes sure the auth middleware is on its connection
 * (installing it sends the server the URL and token) and updates the status bar.
 */
export async function deliverCredentialsOnStart(
  context: vscode.ExtensionContext,
  client: object,
  statusBar: ConnectionStatus,
): Promise<void> {
  try {
    // The connection is private to the client
    const connection = (client as { _connection?: MessageConnection })._connection;
    if (connection !== undefined) {
      // Does nothing if the middleware is already on this connection: it then sent the
      // credentials when it was installed
      await AuthMiddleware.install(context, connection);
    }
  } catch (error) {
    console.error("Error setting up auth middleware:", error);
  }
  if (await AuthManager.hasCredentials(context)) {
    statusBar.checkConnectionStatus();
  }
}

/**
 * A workspace's own URL and token only apply once the workspace is trusted, and granting trust
 * doesn't by itself send the server new settings, so this sends them.
 */
export async function deliverCredentialsOnTrust(
  client: CredentialsClient,
  statusBar: ConnectionStatus,
): Promise<void> {
  try {
    if (AuthManager.usesWorkspaceCredentials()) {
      await sendServerConfiguration(client);
    }
  } catch (error) {
    console.error("Failed to send the workspace's connection settings to the server:", error);
  }
  statusBar.checkConnectionStatus();
}
